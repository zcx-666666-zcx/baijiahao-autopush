"""Export explicitly selected exhibition facts and pending Baijiahao drafts.

This command reads the source project only and never connects to a service.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import sys
import unicodedata
import zipfile
from pathlib import Path

import yaml
from PIL import Image, ImageOps, UnidentifiedImageError

FIELD_LIMITS = {
    'name': 200, 'start_time': 120, 'end_time': 120, 'venue': 300, 'address': 300,
    'city': 120, 'organizer': 300, 'scale': 200, 'scope': 4000, 'highlights': 4000,
    'edition': 200, 'host': 300, 'co_organizer': 300, 'audience': 4000,
    'exhibitors': 4000, 'zones': 4000, 'events': 4000, 'admission': 4000,
}
FIELDS = tuple(FIELD_LIMITS)
FIELD_LABELS = dict(zip(FIELDS, ('展会名称', '开始时间', '结束时间', '场馆', '地址', '城市', '主办方',
                                 '规模', '展品范围', '亮点', '届次', '主办', '协办', '观众', '参展商',
                                 '展区', '活动', '入场信息')))
PROJECT = 'exhibition-collection'
MAX_IMAGE = 10 * 1024 * 1024
MAX_ARCHIVE = 100 * 1024 * 1024
MAX_PIXELS = 25_000_000
MAX_ITEMS = 100
IMAGE_BLOCK = re.compile(r'!\[[^\]]*\]\(([^\n]+)\)\Z')


class ExportError(ValueError):
    """A safe message for a failed offline export."""


def inside(path: Path, root: Path) -> bool:
    return path == root or path.is_relative_to(root)


def valid_source_id(value) -> bool:
    return (isinstance(value, str) and 1 <= len(value) <= 160 and
            all(unicodedata.category(char) != 'Cc' for char in value))


def legacy_exhibition_rows(root: Path) -> list:
    source = root / '文章生成系统/配置/展会配置.json'
    try:
        payload = json.loads(source.read_text(encoding='utf-8'))
        rows = payload['exhibitions']
    except (OSError, UnicodeError, ValueError, KeyError, TypeError) as exc:
        raise ExportError('无法读取原项目的展会配置') from exc
    if not isinstance(rows, list):
        raise ExportError('原项目的展会配置格式不正确')
    return rows


def list_exhibitions(root: Path) -> list[dict[str, str]]:
    result = []
    for row in legacy_exhibition_rows(Path(root)):
        if not isinstance(row, dict) or not isinstance(row.get('fields'), dict):
            continue
        source_id = row.get('id')
        name = row['fields'].get('name')
        if valid_source_id(source_id) and isinstance(name, str):
            result.append({'id': source_id, 'name': name.strip()})
    return result


def read_exhibitions(root: Path, ids: list[str]) -> dict:
    rows = legacy_exhibition_rows(root)
    result = {}
    for row in rows:
        if not isinstance(row, dict) or row.get('id') not in ids:
            continue
        source_id = row['id']
        fields = row.get('fields')
        if source_id in result or not isinstance(fields, dict):
            raise ExportError('所选展会存在重复或无效配置')
        values = {}
        for field in FIELDS:
            value = fields.get(field, '')
            if value is None:
                value = ''
            if not isinstance(value, str) or len(value) > FIELD_LIMITS[field]:
                raise ExportError('所选展会的资料格式不正确')
            values[field] = value.strip()
        if not values['name']:
            raise ExportError('所选展会缺少名称')
        result[source_id] = {'source': {'project': PROJECT, 'id': source_id}, **values,
                             'visible': row.get('visible', True) is True}
    if set(ids) != set(result):
        raise ExportError('未找到所选展会')
    return result


def read_article(path: Path, pending: Path) -> tuple[dict, list[str]]:
    try:
        file = path.resolve(strict=True)
        if not file.is_file() or not file.is_relative_to(pending) or file.suffix.lower() != '.md':
            raise ExportError('只允许选择百家号待发布目录中的文章')
        if file.stat().st_size > 1024 * 1024:
            raise ExportError('文章文件过大')
        text = file.read_text(encoding='utf-8').replace('\r\n', '\n')
        match = re.fullmatch(r'---\n(.*?)\n---\n(.*)', text, re.DOTALL)
        if not match:
            raise ExportError('文章格式不正确')
        meta = yaml.safe_load(match.group(1))
    except (OSError, UnicodeError, yaml.YAMLError) as exc:
        raise ExportError('无法读取所选文章') from exc
    if not isinstance(meta, dict) or any(meta.get(k) != v for k, v in
                                         (('platform', 'baijiahao'), ('article_kind', 'pending'), ('state', 'pending'))):
        raise ExportError('只允许导出百家号待发布文章')
    title = meta.get('title')
    exhibition_id = meta.get('exhibition_id')
    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 200 or not isinstance(exhibition_id, str):
        raise ExportError('文章标题或展会信息不正确')
    paragraphs, images = [], []
    for block in re.split(r'\n\s*\n', match.group(2)):
        block = block.strip()
        if not block:
            continue
        image = IMAGE_BLOCK.fullmatch(block)
        if image:
            images.append(image.group(1).strip())
        else:
            if '![' in block:
                raise ExportError('文章图片格式不正确')
            paragraphs.append(''.join(block.splitlines()))
    if len(paragraphs) != 4 or len(images) != 4 or len('\n\n'.join(paragraphs)) > 50000:
        raise ExportError('文章必须包含四段正文和四张图片')
    if not isinstance(meta.get('contact_image'), str) or meta['contact_image'] != images[1]:
        raise ExportError('文章第二张图片与联系方式图片不一致')
    source_id = hashlib.sha256(file.relative_to(pending).as_posix().encode('utf-8')).hexdigest()
    return {'source': {'project': PROJECT, 'id': source_id}, 'exhibition_source_id': exhibition_id,
            'title': title.strip(), 'body': '\n\n'.join(paragraphs)}, images


def read_image(root: Path, reference: str) -> tuple[str, bytes]:
    raw = Path(reference)
    if raw.is_absolute() or '..' in raw.parts or '\\' in reference:
        raise ExportError('文章图片路径不受支持')
    recognized = root / '文章生成系统/文章生成数据源/展会识别后图片'
    intake = root / '文章生成系统/展会录入/records'
    candidate = root / raw if raw.parts and raw.parts[0] == '文章生成系统' else recognized / raw
    try:
        path = candidate.resolve(strict=True)
        allowed = [recognized.resolve(), intake.resolve()]
        if not any(path.is_relative_to(parent) for parent in allowed) or not path.is_file():
            raise ExportError('文章图片不在允许的素材目录')
        if path.stat().st_size > MAX_IMAGE:
            raise ExportError('文章图片超过10 MB')
        with Image.open(path) as image:
            if image.format not in {'JPEG', 'PNG', 'WEBP'} or image.width * image.height > MAX_PIXELS:
                raise ExportError('文章图片格式或尺寸不受支持')
            image.load()
            alpha = 'A' in image.getbands() or 'transparency' in image.info
            cleaned = ImageOps.exif_transpose(image).convert('RGBA' if alpha else 'RGB')
            while True:
                output = io.BytesIO()
                cleaned.save(output, format='PNG', optimize=True)
                if output.tell() <= MAX_IMAGE:
                    break
                width, height = cleaned.size
                if min(width, height) <= 1:
                    raise ExportError('去除元数据后的图片超过10 MB')
                cleaned = cleaned.resize((max(1, int(width * 0.8)), max(1, int(height * 0.8))), Image.Resampling.LANCZOS)
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        raise ExportError('无法读取文章图片') from exc
    data = output.getvalue()
    if len(data) > MAX_IMAGE:
        raise ExportError('去除元数据后的图片超过10 MB')
    return hashlib.sha256(data).hexdigest(), data


def export_package(root, output, *, exhibition_ids, article_paths=(), include_contact_image=False):
    root = Path(root).resolve(strict=True)
    output = Path(output).absolute()
    ids = list(exhibition_ids)
    paths = list(article_paths)
    if not ids or len(ids) > MAX_ITEMS or any(not valid_source_id(value) for value in ids) or len(ids) != len(set(ids)):
        raise ExportError('请选择不超过100个有效展会')
    if len(paths) > MAX_ITEMS or (paths and not include_contact_image):
        raise ExportError('选择文章时须明确允许导出联系方式图片，且文章不超过100篇')
    if inside(output.resolve(strict=False), root):
        raise ExportError('导出文件不能保存在原项目内')
    exhibitions = read_exhibitions(root, ids)
    pending = (root / '文章生成系统/各平台待发布文章/baijiahao').resolve()
    articles, image_data, seen = [], {}, set()
    image_bytes = 0
    for item in paths:
        path = Path(item)
        article, references = read_article(path if path.is_absolute() else root / path, pending)
        if article['source']['id'] in seen:
            raise ExportError('请勿重复选择同一篇文章')
        seen.add(article['source']['id'])
        exhibition = exhibitions.get(article['exhibition_source_id'])
        if not exhibition:
            raise ExportError('文章所属展会未被选中')
        facts = [f'{FIELD_LABELS[key]}：{exhibition[key]}' for key in FIELDS if exhibition[key] and '信息缺失' not in exhibition[key]]
        article['facts'] = '\n'.join(facts)[:30000]
        article['images'] = []
        article_digests = set()
        for index, reference in enumerate(references):
            digest, content = read_image(root, reference)
            if digest in article_digests:
                raise ExportError('同一文章的四张图片不能重复')
            article_digests.add(digest)
            if digest not in image_data:
                image_bytes += len(content)
                if image_bytes > MAX_ARCHIVE:
                    raise ExportError('导出图片总量超过100 MB，请减少选择内容')
                image_data[digest] = content
            article['images'].append({'path': f'images/{digest}.png', 'sha256': digest,
                                      'role': 'contact' if index == 1 else 'scene'})
        articles.append(article)
    manifest = {'schema_version': 1, 'exhibitions': [exhibitions[value] for value in ids], 'articles': articles}
    try:
        with output.open('xb') as stream:
            try:
                with zipfile.ZipFile(stream, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
                    archive.writestr('manifest.json', json.dumps(manifest, ensure_ascii=False, separators=(',', ':')))
                    for digest, content in image_data.items():
                        archive.writestr(f'images/{digest}.png', content)
                if stream.tell() > MAX_ARCHIVE:
                    raise ExportError('导出包超过100 MB，请减少选择内容')
                stream.flush()
                os.fsync(stream.fileno())
            except BaseException:
                stream.close()
                output.unlink(missing_ok=True)
                raise
    except FileExistsError as exc:
        raise ExportError('导出文件已存在，请选择新文件名') from exc
    except OSError as exc:
        raise ExportError('无法写入导出文件') from exc


def main():
    parser = argparse.ArgumentParser(description='离线导出选中的展会和百家号待发布稿')
    parser.add_argument('--source', required=True, help='原项目根目录')
    parser.add_argument('--list-exhibitions', action='store_true', help='只列出可选择的展会，不导出数据')
    parser.add_argument('--output', help='新的 ZIP 文件路径（不能位于原项目内）')
    parser.add_argument('--exhibition', action='append', default=[], help='需导出的展会 ID，可重复')
    parser.add_argument('--article', action='append', default=[], help='需导出的待发布文章路径，可重复')
    parser.add_argument('--include-contact-image', action='store_true', help='明确允许导出所选文章中的联系方式图片')
    args = parser.parse_args()
    try:
        if args.list_exhibitions:
            if args.output or args.exhibition or args.article or args.include_contact_image:
                raise ExportError('列出展会时不能同时导出')
            for row in list_exhibitions(Path(args.source)):
                print(f"{row['id']}\t{row['name']}")
            return 0
        if not args.output:
            raise ExportError('请选择新的导出文件')
        export_package(args.source, args.output, exhibition_ids=args.exhibition,
                       article_paths=args.article, include_contact_image=args.include_contact_image)
    except (ExportError, OSError) as exc:
        print(f'导出失败：{exc}', file=sys.stderr)
        return 1
    print('导出完成：请在独立产品中预览并确认导入。')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
