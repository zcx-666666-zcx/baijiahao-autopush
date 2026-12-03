const select = document.getElementById('article')
const choose = document.getElementById('choose')
const status = document.getElementById('status')

window.articlePicker.list().then(articles => {
  for (const article of articles) {
    const option = document.createElement('option')
    option.value = article.id
    option.textContent = article.title
    select.append(option)
  }
  if (!articles.length) status.textContent = '没有可准备的已核对文章。'
}).catch(() => { status.textContent = '无法加载文章，请重试。' })

select.addEventListener('change', () => { choose.disabled = !select.value })
choose.addEventListener('click', () => { if (select.value) window.articlePicker.choose(select.value) })
document.getElementById('cancel').addEventListener('click', () => window.articlePicker.cancel())
