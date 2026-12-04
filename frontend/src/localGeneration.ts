type ExhibitionInput = {
  id: string
  name: string
  asset_refs: { asset_id: string; role: string }[]
}

const labels: Record<string, string> = {
  name: '展会名称', start_time: '开始时间', end_time: '结束时间', venue: '场馆', address: '地址',
  city: '城市', organizer: '主办方', scale: '规模', scope: '展品范围', highlights: '亮点',
  edition: '届数', host: '承办方', co_organizer: '协办方', audience: '观众', exhibitors: '参展商',
  zones: '展区', events: '活动', admission: '入场',
}

export function localGenerationInput(input: { topic: string; facts: string; style: string; exhibition?: ExhibitionInput }, availableIds: string[]) {
  const exhibition = input.exhibition
  const facts = exhibition ? Object.entries(labels).flatMap(([key, label]) => {
    const value = (exhibition as unknown as Record<string, unknown>)[key]
    return typeof value === 'string' && value.trim() && !value.trim().endsWith('信息缺失') ? [`${label}：${value.trim()}`] : []
  }) : []
  if (input.facts.trim()) facts.push(input.facts.trim())
  const available = new Set(availableIds)
  const seen = new Set<string>()
  const refs = exhibition?.asset_refs.filter(ref => {
    if (!available.has(ref.asset_id) || seen.has(ref.asset_id)) return false
    seen.add(ref.asset_id)
    return true
  }) || []
  const scenes = refs.filter(ref => ref.role === 'scene').map(ref => ref.asset_id)
  const contact = refs.find(ref => ref.role === 'contact')?.asset_id
  return {
    payload: { topic: input.topic.trim() || exhibition?.name || '', facts: facts.join('\n'), style: input.style },
    imageSlots: scenes.length >= 3 && contact ? [scenes[0], contact, scenes[1], scenes[2]] : [],
  }
}
