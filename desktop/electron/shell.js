const buttons = { workspace: document.getElementById('workspace'), account: document.getElementById('account') }
const notice = document.getElementById('notice')
const identify = document.getElementById('identify')
const prepare = document.getElementById('prepare')
const controls = document.getElementById('browser-controls')
const back = document.getElementById('back')
const forward = document.getElementById('forward')
const reload = document.getElementById('reload')
let associationAvailable = false

function selectPage(name) {
  for (const [key, item] of Object.entries(buttons)) {
    item.classList.toggle('active', key === name)
    item.setAttribute('aria-pressed', key === name ? 'true' : 'false')
  }
  controls.hidden = name !== 'account'
  identify.hidden = name !== 'account' || !associationAvailable
  prepare.hidden = true
  notice.textContent = name === 'account' ? '请登录要使用的百家号' : '自动发布暂未开放'
  notice.classList.remove('error')
}

back.addEventListener('click', () => void window.desktop.navigate('back'))
forward.addEventListener('click', () => void window.desktop.navigate('forward'))
reload.addEventListener('click', () => void window.desktop.navigate('reload'))
window.desktop.onNavigation(state => {
  back.disabled = !state.canGoBack
  forward.disabled = !state.canGoForward
})
window.desktop.onPage(selectPage)
window.desktop.onAssociation(enabled => {
  associationAvailable = enabled === true
  identify.hidden = !associationAvailable || controls.hidden
})

for (const [name, button] of Object.entries(buttons)) {
  button.addEventListener('click', async () => {
    button.disabled = true
    try {
      const result = await window.desktop.show(name)
      if (!result.ok) { notice.textContent = result.message; notice.classList.add('error'); return }
      selectPage(name)
    } catch { notice.textContent = '打开失败，请重新试一次'; notice.classList.add('error') }
    finally { button.disabled = false }
  })
}

identify.addEventListener('click', async () => {
  identify.disabled = true
  notice.textContent = '正在识别账号，请稍候'
  notice.classList.remove('error')
  try {
    const result = await window.desktop.identify()
    notice.textContent = result.message
    notice.classList.toggle('error', !result.ok)
  } catch { notice.textContent = '识别失败，请检查百家号登录状态'; notice.classList.add('error') }
  finally { identify.disabled = false }
})

prepare.addEventListener('click', async () => {
  prepare.disabled = true
  identify.disabled = true
  notice.textContent = '正在准备，请稍候'
  notice.classList.remove('error')
  try {
    const result = await window.desktop.prepare()
    notice.textContent = result.message
    notice.classList.toggle('error', !result.ok)
  } catch { notice.textContent = '准备失败，请检查账号和文章'; notice.classList.add('error') }
  finally { prepare.disabled = false; identify.disabled = false }
})

window.desktop.onStatus(message => {
  selectPage('workspace')
  notice.textContent = message
  notice.classList.add('error')
  identify.hidden = true
  prepare.hidden = true
})
