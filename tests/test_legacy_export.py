import hashlib
import io
import json
import random
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from migration.export_legacy import ExportError, export_package, read_image


class LegacyExportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='legacy-export-')
        self.base = Path(self.tmp.name)
        self.root = self.base / 'source'
        self.config = self.root / '文章生成系统/配置/展会配置.json'
        self.config.parent.mkdir(parents=True)
        self.config.write_text(json.dumps({'exhibitions': [
            {'id': 'one', 'visible': True, 'fields': {'name': '某展会', 'scene_image_dir': '/private/path', 'city': '上海'}},
            {'id': 'two', 'visible': False, 'fields': {'name': '其他展会'}}
        ]}, ensure_ascii=False), encoding='utf8')
        self.pending = self.root / '文章生成系统/各平台待发布文章/baijiahao/exhibition'
        self.pending.mkdir(parents=True)
        self.images = self.root / '文章生成系统/文章生成数据源/展会识别后图片'
        self.images.mkdir(parents=True)
        for n in range(4):
            image = Image.new('RGB', (4, 4), (n * 30, 20, 50))
            exif = Image.Exif()
            exif[270] = 'private metadata'
            image.save(self.images / f'{n}.jpg', exif=exif)
        self.article = self.pending / 'article.md'
        self.article.write_text('---\ntitle: "标题"\nplatform: "baijiahao"\narticle_kind: "pending"\nstate: "pending"\nexhibition_id: "one"\ncontact_image: "1.jpg"\n---\n\n' +
                                '\n\n'.join(['第一段', '![现场](0.jpg)', '![联系](1.jpg)', '第二段',
                                               '![现场](2.jpg)', '第三段', '![现场](3.jpg)', '第四段']) + '\n', encoding='utf8')
        self.out = self.base / 'export.zip'

    def tearDown(self):
        self.tmp.cleanup()

    def export(self, **kwargs):
        export_package(self.root, self.out, exhibition_ids=['one'], **kwargs)

    def test_exhibition_selection_uses_allowlist_and_no_paths(self):
        self.export()
        with zipfile.ZipFile(self.out) as package:
            self.assertEqual(package.namelist(), ['manifest.json'])
            raw = package.read('manifest.json').decode('utf8')
            manifest = json.loads(raw)
        self.assertEqual(len(manifest['exhibitions']), 1)
        self.assertEqual(manifest['exhibitions'][0]['source']['id'], 'one')
        self.assertEqual(manifest['exhibitions'][0]['name'], '某展会')
        self.assertEqual(manifest['articles'], [])
        self.assertNotIn('/private/path', raw)
        self.assertNotIn('其他展会', raw)

    def test_selected_article_has_ordered_images_without_metadata(self):
        self.export(article_paths=[self.article], include_contact_image=True)
        with zipfile.ZipFile(self.out) as package:
            manifest = json.loads(package.read('manifest.json'))
            article = manifest['articles'][0]
            self.assertEqual(article['body'], '第一段\n\n第二段\n\n第三段\n\n第四段')
            self.assertEqual([item['role'] for item in article['images']], ['scene', 'contact', 'scene', 'scene'])
            self.assertNotIn(str(self.root), json.dumps(manifest, ensure_ascii=False))
            for image in article['images']:
                data = package.read(image['path'])
                self.assertEqual(hashlib.sha256(data).hexdigest(), image['sha256'])
                self.assertNotIn(b'private metadata', data)
        self.assertTrue(self.article.exists())

    def test_contact_image_requires_explicit_consent(self):
        with self.assertRaises(ExportError):
            self.export(article_paths=[self.article])
        self.assertFalse(self.out.exists())

    def test_archived_or_other_platform_article_rejected(self):
        outside = self.base / 'published.md'
        outside.write_text(self.article.read_text(encoding='utf8'), encoding='utf8')
        with self.assertRaises(ExportError):
            self.export(article_paths=[outside], include_contact_image=True)

    def test_path_traversal_and_existing_output_are_rejected(self):
        self.article.write_text(self.article.read_text(encoding='utf8').replace('0.jpg', '../../private.jpg'), encoding='utf8')
        with self.assertRaises(ExportError):
            self.export(article_paths=[self.article], include_contact_image=True)
        self.out.write_bytes(b'keep')
        with self.assertRaises(ExportError):
            self.export()
        self.assertEqual(self.out.read_bytes(), b'keep')

    def test_unknown_exhibition_and_unselected_article_exhibition_are_rejected(self):
        with self.assertRaises(ExportError):
            export_package(self.root, self.out, exhibition_ids=['missing'])
        with self.assertRaises(ExportError):
            export_package(self.root, self.out, exhibition_ids=['two'], article_paths=[self.article], include_contact_image=True)

    def test_contact_image_must_match_second_image(self):
        self.article.write_text(self.article.read_text(encoding='utf8').replace('contact_image: "1.jpg"', 'contact_image: "3.jpg"'), encoding='utf8')
        with self.assertRaises(ExportError):
            self.export(article_paths=[self.article], include_contact_image=True)
        self.assertFalse(self.out.exists())

    def test_exhibition_field_exceeding_import_limit_is_rejected(self):
        config = json.loads(self.config.read_text(encoding='utf8'))
        config['exhibitions'][0]['fields']['city'] = '城' * 121
        self.config.write_text(json.dumps(config, ensure_ascii=False), encoding='utf8')
        with self.assertRaises(ExportError):
            self.export()

    def test_duplicate_scene_image_content_is_preserved(self):
        (self.images / '2.jpg').write_bytes((self.images / '0.jpg').read_bytes())
        self.export(article_paths=[self.article], include_contact_image=True)
        with zipfile.ZipFile(self.out) as package:
            images = json.loads(package.read('manifest.json'))['articles'][0]['images']
        self.assertEqual(images[0]['sha256'], images[2]['sha256'])

    def test_large_cleaned_image_is_resized_without_modifying_source(self):
        source = self.images / 'large.jpg'
        pixels = random.Random(11).randbytes(256 * 256 * 3)
        Image.frombytes('RGB', (256, 256), pixels).save(source, quality=30)
        before = source.read_bytes()
        with patch('migration.export_legacy.MAX_IMAGE', 32768):
            _, data = read_image(self.root, 'large.jpg')
        self.assertLessEqual(len(data), 32768)
        self.assertEqual(source.read_bytes(), before)
        with Image.open(io.BytesIO(data)) as image:
            self.assertLess(image.width, 256)
            self.assertEqual(image.getexif(), {})

    def test_unicode_exhibition_ids_are_preserved(self):
        config = json.loads(self.config.read_text(encoding='utf8'))
        config['exhibitions'][0]['id'] = '展会一'
        self.config.write_text(json.dumps(config, ensure_ascii=False), encoding='utf8')
        self.article.write_text(self.article.read_text(encoding='utf8').replace('exhibition_id: "one"', 'exhibition_id: "展会一"'), encoding='utf8')
        export_package(self.root, self.out, exhibition_ids=['展会一'], article_paths=[self.article], include_contact_image=True)
        with zipfile.ZipFile(self.out) as package:
            manifest = json.loads(package.read('manifest.json'))
        self.assertEqual(manifest['exhibitions'][0]['source']['id'], '展会一')
        self.assertEqual(manifest['articles'][0]['exhibition_source_id'], '展会一')


if __name__ == '__main__':
    unittest.main()
