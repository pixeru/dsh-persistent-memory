// DSH Persistent Memory — browser half: the memory switches in Settings → General.
//
// The web client's module system serves this file for the plugin's profile entry
// (package.json "dsh.client"). The rows appear while the Host serves the plugin's live
// settings, and save through the shared configuration form, which writes the active
// profile and applies the change at once:
//   - Auto memory          → `enabled`
//   - Memory consolidation → `consolidation.enabled`
// It is a plain script with no build step and uses only the modules every client
// plugin receives.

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
    // Host profile entry whose fields the switches edit.
    const NAMESPACE = 'persistent-memory'
    const LOCALE = 'settings.persistentMemory'

    const css = '.dshpm_row{border-bottom:.5px solid var(--dsw-alias-border-l2);justify-content:space-between;align-items:center;gap:24px;padding:16px 0;display:flex}.dshpm_title{font-size:14px;line-height:20px}.dshpm_description{color:var(--dsw-alias-label-secondary);margin-top:4px;font-size:12px;line-height:18px}'
    const styleId = `${PACKAGE}/MemoryRows.css`
    if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css=${JSON.stringify(styleId)}]`) === null) {
      const tag = document.createElement('style')
      tag.dataset.plugin = PACKAGE
      tag.dataset.pluginCss = styleId
      tag.textContent = css
      document.head.appendChild(tag)
    }
    const classes = { row: 'dshpm_row', title: 'dshpm_title', description: 'dshpm_description' }

    /** Ordered writes of the settings, and a save notice that outlives the settings panel. */
    class MemoryPreferences {
      state = createSnapshotStore({ busy: false, notice: null, sequence: 0 })

      constructor(form) {
        this.form = form
      }

      setEnabled(enabled) {
        return this.save(() => this.form.set('enabled', enabled))
      }

      setConsolidation(enabled) {
        return this.save(() => this.form.mutate([{ op: 'set', path: ['consolidation', 'enabled'], value: enabled }]))
      }

      /** Save one change; a refused or failed write leaves the accepted value showing. */
      async save(write) {
        if (this.state.getSnapshot().busy) return
        this.state.update((state) => {
          state.busy = true
          state.notice = null
        })
        let accepted = false
        try {
          accepted = await write()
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

    function SwitchRow({ title, description, checked, disabled, onChange }) {
      return jsxs('div', {
        className: classes.row,
        children: [
          jsxs('div', {
            children: [
              jsx('div', { className: classes.title, children: title }),
              jsx('div', { className: classes.description, children: description }),
            ],
          }),
          jsx(Switch, { checked, label: title, disabled, onChange }),
        ],
      })
    }

    /** Auto memory: the switch shows the accepted value. */
    function AutoMemoryRow({ useMemory, useMutation, setEnabled, t }) {
      const memory = useMemory((value) => value)
      const busy = useMutation((value) => value.busy)
      return SwitchRow({
        title: t('title'),
        description: t('description'),
        checked: memory.value?.enabled === true,
        disabled: busy || memory.status !== 'ready' || !memory.writable,
        onChange: (enabled) => {
          setEnabled(enabled)
        },
      })
    }

    /** Memory consolidation: only meaningful, and only editable, while auto memory is on. */
    function ConsolidationRow({ useMemory, useMutation, setConsolidation, t }) {
      const memory = useMemory((value) => value)
      const busy = useMutation((value) => value.busy)
      const autoMemory = memory.value?.enabled === true
      return SwitchRow({
        title: t('consolidationTitle'),
        description: t('consolidationDescription'),
        checked: memory.value?.consolidation?.enabled === true,
        disabled: busy || !autoMemory || memory.status !== 'ready' || !memory.writable,
        onChange: (enabled) => {
          setConsolidation(enabled)
        },
      })
    }

    /** Save outcome, kept visible after Settings closes. */
    function MemoryToast({ useMutation, dismiss, t }) {
      const state = useMutation((value) => value)
      if (state.notice === null) return null
      return jsx(Toast, { text: t(state.notice), onDone: dismiss, ...(state.notice === 'saved' ? { tone: 'success' } : {}) }, state.sequence)
    }

    const en = {
      title: 'Auto memory',
      description: 'Remember useful context across conversations. The agent saves memories as it works and loads them in new sessions. Turning this off keeps your memory files.',
      consolidationTitle: 'Memory consolidation',
      consolidationDescription: 'About once a day, tidy saved memories in the background: merge duplicates, correct or remove outdated ones, and keep the index short.',
      saved: 'Preference saved',
      failed: 'Could not save preference',
    }
    const zh = {
      title: '自动记忆',
      description: '在对话之间记住有用的上下文。智能体会在工作时保存记忆，并在新会话中加载。关闭后会保留已有的记忆文件。',
      consolidationTitle: '记忆整理',
      consolidationDescription: '大约每天一次在后台整理已保存的记忆：合并重复项、更正或删除过时的内容，并保持索引简短。',
      saved: '设置已保存',
      failed: '无法保存设置',
    }

    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(LOCALE, { en, zh }))
      const form = ctx.configForms.get(NAMESPACE)
      const preferences = new MemoryPreferences(form)
      const face = () => ({
        hooks: { memory: form, mutation: preferences.state },
        setEnabled: (enabled) => preferences.setEnabled(enabled),
        setConsolidation: (enabled) => preferences.setConsolidation(enabled),
        dismiss: () => {
          preferences.dismiss()
        },
      })
      // Shown only while the Host serves the plugin's settings (installed and active).
      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () => {
        const disposers = [
          ctx.slots.inject('settings.general.item', () => ctx.slots.register({ name: 'settings.general.item', id: NAMESPACE, order: 40, locale: LOCALE, inject: face }, AutoMemoryRow)),
          ctx.slots.inject('settings.general.item', () => ctx.slots.register({ name: 'settings.general.item', id: `${NAMESPACE}-consolidation`, order: 41, locale: LOCALE, inject: face }, ConsolidationRow)),
        ]
        return () => {
          for (const dispose of disposers) {
            if (typeof dispose === 'function') dispose()
          }
        }
      }))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'persistent-memory-toast',
        locale: LOCALE,
        inject: face,
      }, MemoryToast))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
