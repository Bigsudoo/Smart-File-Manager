// 首次绘制前应用外观。便携版随自身的用户数据保存偏好。
;(() => {
  const key = 'folio.theme'
  const system = matchMedia('(prefers-color-scheme: dark)')
  let choice = 'system'
  try {
    const saved = localStorage.getItem(key)
    if (saved === 'dark' || saved === 'light') choice = saved
  } catch { /* 禁用本地存储时仍可切换本次会话的外观。 */ }
  function apply() {
    const root = document.documentElement
    const next = choice === 'system' ? (system.matches ? 'dark' : 'light') : choice
    if (root.dataset.theme === next) return
    // 统一切换底色和字色，避免渐变背景先切换、前景仍停留在旧主题。
    root.classList.add('changing-theme')
    root.dataset.theme = next
    if (document.body) {
      void document.body.offsetWidth
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        document.body.animate([{ opacity: .9 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' })
      }
    }
    root.classList.remove('changing-theme')
  }
  apply()
  system.addEventListener('change', apply)
  document.addEventListener('DOMContentLoaded', () => {
    const quick = document.getElementById('quick-theme')
    const select = document.getElementById('theme-choice')
    function updateLabel() {
      quick.title = document.documentElement.dataset.theme === 'dark' ? '切换到浅色' : '切换到深色'
      quick.setAttribute('aria-label', quick.title)
    }
    updateLabel()
    system.addEventListener('change', updateLabel)
    quick.onclick = () => {
      select.value = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
      select.dispatchEvent(new Event('change'))
    }
    select.value = choice
    select.onchange = () => {
      choice = select.value
      apply()
      updateLabel()
      try { localStorage.setItem(key, choice) } catch { /* 仅本次会话生效。 */ }
    }
  })
})()
