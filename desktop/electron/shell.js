const buttons = { workspace: document.getElementById('workspace'), account: document.getElementById('account') }
const notice = document.getElementById('notice')
const identify = document.getElementById('identify')
const prepare = document.getElementById('prepare')
const update = document.getElementById('update')
const controls = document.getElementById('browser-controls')
const back = document.getElementById('back')
const forward = document.getElementById('forward')
const reload = document.getElementById('reload')
const address = document.getElementById('address')
const addressForm = document.getElementById('address-form')
let associationAvailable = false

function selectPage(name) {
  for (const [key, item] of Object.entries(buttons)) {
    item.classList.toggle('active', key === name)
    item.setAttribute('aria-pressed', key === name ? 'true' : 'false')
  }
  controls.hidden = name !== 'account'
  identify.hidden = name !== 'account' || !associationAvailable
  prepare.hidden = name !== 'account'
  notice.textContent = ''
  notice.classList.remove('error')
}

back.addEventListener('click', () => void window.desktop.navigate('back'))
forward.addEventListener('click', () => void window.desktop.navigate('forward'))
reload.addEventListener('click', () => void window.desktop.navigate('reload'))
window.desktop.onNavigation(state => {
  back.disabled = !state.canGoBack
  forward.disabled = !state.canGoForward
  if (document.activeElement !== address) address.value = state.url || ''
  reload.title = state.loading ? '正在加载，点击刷新' : '刷新'
})
address.addEventListener('blur', () => { if (!address.value.trim()) address.value = '' })
addressForm.addEventListener('submit', async event => {
  event.preventDefault()
  try {
    const result = await window.desktop.openAddress(address.value)
    if (!result.ok) { notice.textContent = result.message; notice.classList.add('error') }
    else { notice.textContent = ''; notice.classList.remove('error'); address.blur() }
  } catch { notice.textContent = '无法打开页面'; notice.classList.add('error') }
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
  notice.textContent = '正在发布，请稍候'
  notice.classList.remove('error')
  try {
    const result = await window.desktop.publishLocal()
    notice.textContent = result.message
    notice.classList.toggle('error', !result.ok)
  } catch { notice.textContent = '发布未完成，请查看发布记录并核实'; notice.classList.add('error') }
  finally { prepare.disabled = false; identify.disabled = false }
})

update.addEventListener('click', async () => {
  update.disabled = true
  notice.textContent = '正在检查更新'
  notice.classList.remove('error')
  try {
    const result = await window.desktop.update()
    notice.textContent = result.message || ''
    notice.classList.toggle('error', !result.ok)
  } catch { notice.textContent = '检查更新失败，请重试'; notice.classList.add('error') }
  finally { update.disabled = false }
})
window.desktop.onUpdateProgress(message => { notice.textContent = message })

window.desktop.onStatus(message => {
  selectPage('workspace')
  notice.textContent = message
  notice.classList.add('error')
  identify.hidden = true
  prepare.hidden = true
})
