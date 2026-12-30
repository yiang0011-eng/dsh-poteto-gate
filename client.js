/**
 * dsh-poteto-gate — Web 客户端开关（composer 左区，完全权限按钮后面）。
 *
 * 状态读 host 的 session projection「potetoGate」（host 从 session 日志的
 * command/run 折出，per-session 且持久）；切换只发 /poteto on|off 命令。
 * 不在 mount 时发状态命令，不新增 Remote，不复制门禁逻辑。
 */

window.__ModuleLoader__.load({
  id: 'dsh-poteto-gate',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'potetoGate'

    const zh = {
      labelOn: 'Potato 开',
      labelOff: 'Potato 关',
      loading: 'Potato …',
      titleOn: 'dsh-poteto-gate 已开启 — 点击关闭',
      titleOff: 'dsh-poteto-gate 已关闭 — 点击开启',
      busy: '切换中…',
      failed: 'dsh-poteto-gate 开关失败：{message}',
    }
    const en = {
      labelOn: 'Potato on',
      labelOff: 'Potato off',
      loading: 'Potato …',
      titleOn: 'dsh-poteto-gate is on — click to turn off',
      titleOff: 'dsh-poteto-gate is off — click to turn on',
      busy: 'Switching…',
      failed: 'dsh-poteto-gate toggle failed: {message}',
    }

    function textOf(result) {
      if (!result || result.ok !== true || !result.value || !result.value.result) return null
      const r = result.value.result
      if (r.kind !== 'success') return null
      return typeof r.text === 'string' ? r.text : ''
    }

    function messageOf(error) {
      return error && typeof error.message === 'string' ? error.message : String(error)
    }

    function createGateToggle(ctx) {
      return function GateToggle({ sessionId, t, useProjection }) {
        const projected = useProjection('potetoGate')
        const enabled = projected && typeof projected.enabled === 'boolean' ? projected.enabled : null
        const [busy, setBusy] = React.useState(false)
        const [error, setError] = React.useState(null)
        const [hover, setHover] = React.useState(false)
        const [focus, setFocus] = React.useState(false)
        const alive = React.useRef(true)

        React.useEffect(() => {
          alive.current = true
          return () => { alive.current = false }
        }, [])

        React.useEffect(() => {
          if (enabled !== null) setError(null)
        }, [enabled])

        const toggle = React.useCallback(() => {
          if (busy) return
          setBusy(true)
          setError(null)
          const target = enabled === true ? 'off' : 'on'
          void Promise.resolve(ctx.remote.commands.execute(sessionId, '/poteto ' + target, []))
            .then((result) => {
              if (!alive.current) return
              const text = textOf(result)
              if (text === null) throw new Error('unexpected command response')
              // The new state arrives through the potetoGate session projection.
            })
            .catch((e) => { if (alive.current) setError(messageOf(e)) })
            .then(() => { if (alive.current) setBusy(false) })
        }, [busy, enabled, sessionId])

        const loading = enabled === null
        const label = busy ? t('busy') : (loading ? t('loading') : (enabled ? t('labelOn') : t('labelOff')))
        const title = error ? t('failed', { message: error }) : (loading ? t('loading') : (enabled ? t('titleOn') : t('titleOff')))

        return h('button', {
          type: 'button',
          'aria-label': label + ' — ' + title,
          'aria-pressed': enabled === true,
          'aria-busy': busy || undefined,
          title,
          disabled: busy,
          onClick: toggle,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          onFocus: () => setFocus(true),
          onBlur: () => setFocus(false),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            height: '28px',
            padding: '0 10px',
            border: 'none',
            borderRadius: 'var(--dsw-radius-sm)',
            background: enabled === true ? 'var(--dsw-alias-state-success-tertiary)' : 'var(--dsw-alias-state-warn-tertiary)',
            color: enabled === true ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-warn-primary)',
            fontFamily: 'inherit',
            fontSize: '13px',
            lineHeight: '20px',
            fontWeight: 500,
            cursor: busy ? 'default' : 'pointer',
            whiteSpace: 'nowrap',
            outline: focus ? (enabled === true ? '2px solid var(--dsw-alias-state-success-primary)' : '2px solid var(--dsw-alias-state-warn-primary)') : 'none',
            outlineOffset: '2px',
          },
        },
        h('span', {
          'aria-hidden': true,
          style: {
            display: 'inline-block',
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            background: 'currentColor',
            opacity: 1,
            flex: '0 0 auto',
          },
        }),
        label)
      }
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-poteto-gate: client dictionaries')
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'poteto-gate-toggle',
          order: 100,
          locale: NS,
        }, createGateToggle(ctx)))
      },
    }
  },
})
