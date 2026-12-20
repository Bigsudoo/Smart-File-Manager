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
    document.documentElement.dataset.theme = choice === 'system' ? (system.matches ? 'dark' : 'light') : choice
  }
  apply()
  system.addEventListener('change', apply)
  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('theme-choice')
    select.value = choice
    select.onchange = () => {
      choice = select.value
      apply()
      try { localStorage.setItem(key, choice) } catch { /* 仅本次会话生效。 */ }
    }
  })
})()
