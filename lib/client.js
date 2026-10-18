// DSH Persistent Memory — browser half: the "Auto memory" switch in Settings → General.
//
// The web client's module system serves this file for the plugin's profile entry
// (package.json "dsh.client"). The row appears while the Host serves the plugin's live
// settings, and saves the `enabled` field through the shared configuration form, which
// writes the active profile and applies the change at once. It is a plain script with
// no build step and uses only the modules every client plugin receives.

window.__ModuleLoader__.load({
  id: 'dsh-persistent-memory',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')
    const { jsx, jsxs } = require('react/jsx-runtime')
    const { Switch, Toast } = require('@deepseek-ai/dsh-client-ui-primitives')

    const PACKAGE = 'dsh-persistent-memory'
    // Host profile entry whose `enabled` field the switch edits.
    const NAMESPACE = 'persistent-memory'
    const LOCALE = 'settings.persistentMemory'

    const css = '.dshpm_row{border-bottom:.5px solid var(--dsw-alias-border-l2);justify-content:space-between;align-items:center;gap:24px;padding:16px 0;display:flex}.dshpm_title{font-size:14px;line-height:20px}.dshpm_description{color:var(--dsw-alias-label-secondary);margin-top:4px;font-size:12px;line-height:18px}'
    const styleId = `${PACKAGE}/AutoMemoryRow.css`
    if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css=${JSON.stringify(styleId)}]`) === null) {
      const tag = document.createElement('style')
      tag.dataset.plugin = PACKAGE
      tag.dataset.pluginCss = styleId
      tag.textContent = css
      document.head.appendChild(tag)
    }
    const classes = { row: 'dshpm_row', title: 'dshpm_title', description: 'dshpm_description' }

    /** Ordered writes of the setting, and a save notice that outlives the settings panel. */
    class AutoMemoryPreference {
      state = createSnapshotStore({ busy: false, notice: null, sequence: 0 })

      constructor(form) {
        this.form = form
      }

      /** Save the switch; a refused or failed write leaves the accepted value showing. */
      async setEnabled(enabled) {
        if (this.state.getSnapshot().busy) return
        this.state.update((state) => {
          state.busy = true
          state.notice = null
        })
        let accepted = false
        try {
          accepted = await this.form.set('enabled', enabled)
        } catch {}
        this.state.update((state) => {
          state.busy = false
          state.notice = accepted ? 'saved' : 'failed'
          state.sequence++
        })
      }

      dismiss() {
        this.state.update((state) => {
          state.notice = null
        })
      }
    }

    /** The settings row: title, description, and the switch showing the accepted value. */
    function AutoMemoryRow({ useMemory, useMutation, setEnabled, t }) {
      const memory = useMemory((value) => value)
      const busy = useMutation((value) => value.busy)
      return jsxs('div', {
        className: classes.row,
        children: [
          jsxs('div', {
            children: [
              jsx('div', { className: classes.title, children: t('title') }),
              jsx('div', { className: classes.description, children: t('description') }),
            ],
          }),
          jsx(Switch, {
            checked: memory.value?.enabled === true,
            label: t('title'),
            disabled: busy || memory.status !== 'ready' || !memory.writable,
            onChange: (enabled) => {
              setEnabled(enabled)
            },
          }),
        ],
      })
    }

    /** Save outcome, kept visible after Settings closes. */
    function AutoMemoryToast({ useMutation, dismiss, t }) {
      const state = useMutation((value) => value)
      if (state.notice === null) return null
      return jsx(Toast, { text: t(state.notice), onDone: dismiss, ...(state.notice === 'saved' ? { tone: 'success' } : {}) }, state.sequence)
    }

    const en = {
      title: 'Auto memory',
      description: 'Remember useful context across conversations. The agent saves memories as it works and loads them in new sessions. Turning this off keeps your memory files.',
      saved: 'Preference saved',
      failed: 'Could not save preference',
    }
    const zh = {
      title: '自动记忆',
      description: '在对话之间记住有用的上下文。智能体会在工作时保存记忆，并在新会话中加载。关闭后会保留已有的记忆文件。',
      saved: '设置已保存',
      failed: '无法保存设置',
    }

    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(LOCALE, { en, zh }))
      const form = ctx.configForms.get(NAMESPACE)
      const preference = new AutoMemoryPreference(form)
      const face = () => ({
        hooks: { memory: form, mutation: preference.state },
        setEnabled: (enabled) => preference.setEnabled(enabled),
        dismiss: () => {
          preference.dismiss()
        },
      })
      // Shown only while the Host serves the plugin's settings (installed and active).
      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () => ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item',
        id: NAMESPACE,
        order: 40,
        locale: LOCALE,
        inject: face,
      }, AutoMemoryRow))))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'persistent-memory-toast',
        locale: LOCALE,
        inject: face,
      }, AutoMemoryToast))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
