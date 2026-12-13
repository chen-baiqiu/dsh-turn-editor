/* dsh-turn-editor 客户端半侧
   入口一：左侧栏「对话编辑」→ 打开一个完整页面，选会话、列出每次提问、修改/删除。
   入口二：右侧栏「对话编辑」页签 + 对话标题栏按钮（沿用原实现）。
   修改/删除都通过 ctx.sessions.fork({sessionId, atSeq}) 在指定事件边界创建分支，
   原对话从不改动。atSeq 为包含式：分支继承 0..atSeq。 */
window.__ModuleLoader__.load({
  id: 'dsh-turn-editor',
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var React = require('react');
    var h = React.createElement;

    var NS = 'turnEditor';
    var KIND = 'turn-editor';
    var TAB_ID = '@local/dsh-turn-editor';
    var PANEL_KEY = 'turn-editor';
    var tr = function (k, p) { return k; };
    var ctx = null;

    /** 绑定 locale，并自行处理 {name} 占位符（不依赖宿主的 t(key, params) 插值）。 */
    function bindTranslate(ns) {
      var raw = ctx.locale.bind(ns);
      return function (key, params) {
        var text = raw(key);
        if (typeof text !== 'string' || text === '') text = key;
        if (params) {
          Object.keys(params).forEach(function (name) {
            text = text.split('{' + name + '}').join(String(params[name]));
          });
        }
        return text;
      };
    }

    function uuid() {
      try { return globalThis.crypto.randomUUID(); }
      catch (e) { return 'req-' + Date.now() + '-' + Math.random().toString(36).slice(2); }
    }

    /* ---------- 数据辅助（闭包持有 ctx） ---------- */

    function extractTurns(eventSource) {
      var snapshot = eventSource.getSnapshot();
      var entries = (snapshot && snapshot.entries) || [];
      var turns = [];
      for (var i = 0; i < entries.length; i += 1) {
        var e = entries[i] && entries[i].event;
        if (!e || e.type !== 'user/message') continue;
        if (e.surfaceOp !== 'append') continue;
        var data = e.data || {};
        var source = data.source || {};
        if (source.kind !== 'user') continue;
        var content = Array.isArray(data.content) ? data.content : [];
        var text = content.filter(function (b) { return b && b.type === 'text'; })
          .map(function (b) { return b.text || ''; }).join('\n');
        var cutSeq = Math.max(0, e.seq - 1);
        for (var j = i - 1; j >= 0; j -= 1) {
          var pe = entries[j] && entries[j].event;
          if (!pe) continue;
          if (pe.type === 'turn/start') { cutSeq = Math.max(0, pe.seq - 1); break; }
          if (pe.type === 'turn/end') break;
        }
        turns.push({ seq: e.seq, cutSeq: cutSeq, time: e.time, text: text });
      }
      return turns;
    }

    async function listTurns(sessionId, signal) {
      if (!sessionId) return [];
      var binding = ctx.sessions.binding(sessionId);
      if (binding && binding.eventSource) return extractTurns(binding.eventSource);
      return ctx.sessions.using(sessionId, { source: 'turn-editor', signal: signal }, function (reference) {
        return extractTurns(reference.binding.eventSource);
      });
    }

    function forkAt(sessionId, atSeq) {
      return ctx.sessions.fork({ sessionId: sessionId, atSeq: atSeq, increaseTitle: true });
    }

    /**
     * 「回退」：在指定提问之前的事件边界创建分支并打开，不重发任何内容。
     * 效果 = 回到「发这句话之前」的对话状态（新分支里）。
     * 注意：DSH 没有原地回滚，也不会还原文件/配置/环境；这里只能回退对话分支。
     */
    async function rollbackAt(sessionId, turn) {
      var atSeq = typeof turn.cutSeq === 'number' ? turn.cutSeq : Math.max(0, turn.seq - 1);
      var childId = await forkAt(sessionId, atSeq);
      return childId;
    }

    function sendPrompt(sessionId, text) {
      return ctx.remote.session.prompt({
        requestId: uuid(), sessionId: sessionId, mode: 'queue',
        content: [{ type: 'text', text: text }]
      });
    }

    function openSession(id) { ctx.uiWorkspace.openSession(id); }

    function subscribeRefresh(sessionId, cb) {
      var binding = ctx.sessions.binding(sessionId);
      if (!binding || !binding.eventSource || typeof binding.eventSource.subscribe !== 'function') {
        return function () {};
      }
      return binding.eventSource.subscribe(cb);
    }

    /**
     * 会话列表：优先使用 root hook `useSessions`（由 dsh-client-ui-session 通过
     * slots.provideRoot 暴露，hook 名 sessions → prop 名 useSessions）。
     * 绝不在渲染期直接调用 ctx.sessions.list.getSnapshot()——那正是旧版主页面
     * 渲染崩溃、变成空白的原因。失败时回退到 service store，并始终以可见文字报错。
     */
    function useSessionList(useSessions) {
      var stFallback = React.useState(function () {
        try { return ctx.sessions.list.getSnapshot(); }
        catch (e) { return { ids: [], byId: {} }; }
      });
      var fallback = stFallback[0], setFallback = stFallback[1];

      React.useEffect(function () {
        try {
          var store = ctx.sessions.list;
          if (store && typeof store.subscribe === 'function') {
            return store.subscribe(function () {
              try { setFallback(store.getSnapshot()); } catch (e) { /* ignore */ }
            });
          }
        } catch (e) { /* ignore */ }
        return undefined;
      }, []);

      if (typeof useSessions === 'function') {
        try {
          return { snap: useSessions(function (s) { return s; }), fatal: '' };
        } catch (e) {
          return { snap: fallback, fatal: (e && e.message) || String(e) };
        }
      }
      return { snap: fallback, fatal: '' };
    }

    var helpers = {
      listTurns: listTurns, forkAt: forkAt, sendPrompt: sendPrompt,
      openSession: openSession, subscribeRefresh: subscribeRefresh, t: function () { return tr; }
    };

    /* ---------- 样式（仅主题 token） ---------- */
    var S = {
      page: { height: '100%', minHeight: 0, overflowY: 'auto', boxSizing: 'border-box', padding: '24px 32px 64px', maxWidth: 960, color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: 14, lineHeight: 1.5 },
      h1: { fontSize: 20, margin: '0 0 4px', fontWeight: 600 },
      sub: { margin: '0 0 20px', color: 'var(--dsw-alias-label-secondary)', fontSize: 13 },
      root: { display: 'flex', flexDirection: 'column', height: '100%', boxSizing: 'border-box', padding: '14px 14px 24px', gap: 12, overflowY: 'auto', color: 'var(--dsw-alias-label-primary)' },
      head: { display: 'flex', flexDirection: 'column', gap: 4 },
      h2: { margin: 0, fontSize: 15, fontWeight: 600 },
      desc: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      bar: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      select: { height: 34, minWidth: 240, maxWidth: '100%', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', padding: '0 8px', font: 'inherit', fontSize: 13 },
      status: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-secondary)' },
      err: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' },
      ok: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-state-success-primary)' },
      list: { display: 'flex', flexDirection: 'column', gap: 10, listStyle: 'none', margin: '16px 0 0', padding: 0 },
      card: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 12, padding: 14, display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--dsw-alias-bg-layer-1)' },
      cardTop: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 },
      turnTitle: { fontSize: 13, fontWeight: 600 },
      time: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      text: { margin: 0, fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 140, overflow: 'hidden' },
      actions: { display: 'flex', gap: 8 },
      btn: { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', font: 'inherit', fontSize: 12 },
      btnPrimary: { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-brand-primary)', color: '#ffffff', cursor: 'pointer', font: 'inherit', fontSize: 12 },
      btnDanger: { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-state-error-primary)', background: 'transparent', color: 'var(--dsw-alias-state-error-primary)', cursor: 'pointer', font: 'inherit', fontSize: 12 },
      area: { width: '100%', boxSizing: 'border-box', minHeight: 84, resize: 'vertical', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: 13, padding: 8 }
    };

    function fmtTime(value) {
      if (!value) return '';
      try { return new Date(value).toLocaleString(); } catch (e) { return ''; }
    }

    function editorGlyph(size) {
      return h('svg', { viewBox: '0 0 24 24', width: size || 18, height: size || 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
        h('rect', { x: 3, y: 4, width: 12, height: 14, rx: 2 }),
        h('path', { d: 'M7 9h5M7 13h5', strokeLinecap: 'round' }),
        h('path', { d: 'M15 17l3 3 4-5', strokeLinecap: 'round', strokeLinejoin: 'round' })
      );
    }

    /* ---------- 复用的「提问列表 + 修改/删除」组件 ---------- */
    function TurnListView(props) {
      var sessionId = props.sessionId;
      var signal = props.signal;
      var stTurns = React.useState([]); var turns = stTurns[0], setTurns = stTurns[1];
      var stLoading = React.useState(true); var loading = stLoading[0], setLoading = stLoading[1];
      var stError = React.useState(''); var error = stError[0], setError = stError[1];
      var stMsg = React.useState(''); var msg = stMsg[0], setMsg = stMsg[1];
      var stEditing = React.useState(-1); var editing = stEditing[0], setEditing = stEditing[1];
      var stEditText = React.useState(''); var editText = stEditText[0], setEditText = stEditText[1];
      var stConfirm = React.useState(-1); var confirm = stConfirm[0], setConfirm = stConfirm[1];
      var stRollbackConfirm = React.useState(-1); var rollbackConfirm = stRollbackConfirm[0], setRollbackConfirm = stRollbackConfirm[1];
      var stBusy = React.useState(false); var busy = stBusy[0], setBusy = stBusy[1];

      var load = React.useCallback(function () {
        if (!sessionId) { setTurns([]); setLoading(false); return; }
        setLoading(true); setMsg('');
        Promise.resolve(listTurns(sessionId, signal)).then(function (list) {
          setTurns(list || []); setLoading(false); setError('');
        }).catch(function (e) {
          setLoading(false);
          setError(tr('error', { message: (e && e.message) || String(e) }));
        });
      }, [sessionId, signal]);

      React.useEffect(function () { load(); }, [load]);
      React.useEffect(function () {
        if (!sessionId) return function () {};
        return subscribeRefresh(sessionId, function () { load(); });
      }, [sessionId, load]);

      async function doEdit(index) {
        var turn = turns[index];
        if (!turn || !editText.trim()) return;
        setBusy(true); setMsg('');
        try {
          var atSeq = typeof turn.cutSeq === 'number' ? turn.cutSeq : Math.max(0, turn.seq - 1);
          var childId = await forkAt(sessionId, atSeq);
          var res = await sendPrompt(childId, editText.trim());
          if (!res || !res.ok) {
            var er = res && res.error;
            throw new Error((er && er.message) || 'prompt failed');
          }
          setEditing(-1); setConfirm(-1); setMsg(tr('done'));
          openSession(childId);
        } catch (e) {
          setError(tr('error', { message: (e && e.message) || String(e) }));
        } finally { setBusy(false); }
      }

      async function doDelete(index) {
        var turn = turns[index];
        if (!turn) return;
        setBusy(true); setMsg('');
        try {
          var atSeq = typeof turn.cutSeq === 'number' ? turn.cutSeq : Math.max(0, turn.seq - 1);
          var childId = await forkAt(sessionId, atSeq);
          setEditing(-1); setConfirm(-1); setMsg(tr('done'));
          openSession(childId);
        } catch (e) {
          setError(tr('error', { message: (e && e.message) || String(e) }));
        } finally { setBusy(false); }
      }

      async function doRollback(index) {
        var turn = turns[index];
        if (!turn) return;
        setBusy(true); setMsg('');
        try {
          var childId = await rollbackAt(sessionId, turn);
          setEditing(-1); setConfirm(-1); setRollbackConfirm(-1); setMsg(tr('rollbackDone'));
          openSession(childId);
        } catch (e) {
          setError(tr('error', { message: (e && e.message) || String(e) }));
        } finally { setBusy(false); }
      }

      var body;
      if (!sessionId) body = h('p', { style: S.status }, tr('noSession'));
      else if (loading) body = h('p', { style: S.status }, tr('loading'));
      else if (turns.length === 0) body = h('p', { style: S.status }, tr('empty'));
      else body = h('ul', { style: S.list }, turns.map(function (turn, i) {
        return h('li', { key: i, style: S.card },
          h('div', { style: S.cardTop },
            h('span', { style: S.turnTitle }, tr('turn', { n: i + 1 })),
            h('span', { style: S.time }, fmtTime(turn.time))
          ),
          editing === i
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                h('p', { style: S.desc }, tr('editHint')),
                h('textarea', { style: S.area, value: editText, onChange: function (e) { setEditText(e.target.value); } }),
                h('div', { style: S.actions },
                  h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: function () { doEdit(i); } }, busy ? tr('editing') : tr('confirm')),
                  h('button', { type: 'button', style: S.btn, disabled: busy, onClick: function () { setEditing(-1); setMsg(''); } }, tr('cancel'))
                )
              )
            : h('p', { style: S.text }, turn.text || '—'),
          confirm === i
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                h('p', { style: S.desc }, tr('deleteHint')),
                h('div', { style: S.actions },
                  h('button', { type: 'button', style: S.btnDanger, disabled: busy, onClick: function () { doDelete(i); } }, busy ? tr('deleting') : tr('confirmDelete')),
                  h('button', { type: 'button', style: S.btn, disabled: busy, onClick: function () { setConfirm(-1); setMsg(''); } }, tr('cancel'))
                )
              )
            : rollbackConfirm === i
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                  h('p', { style: S.desc }, tr('rollbackHint')),
                  h('div', { style: S.actions },
                    h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: function () { doRollback(i); } }, busy ? tr('rollingBack') : tr('confirmRollback')),
                    h('button', { type: 'button', style: S.btn, disabled: busy, onClick: function () { setRollbackConfirm(-1); setMsg(''); } }, tr('cancel'))
                  )
                )
              : editing !== i
                ? h('div', { style: S.actions },
                    h('button', { type: 'button', style: S.btn, disabled: busy, onClick: function () { setEditing(i); setEditText(turns[i].text); setConfirm(-1); setRollbackConfirm(-1); setMsg(''); } }, tr('edit')),
                    h('button', { type: 'button', style: S.btnDanger, disabled: busy, onClick: function () { setConfirm(i); setEditing(-1); setRollbackConfirm(-1); setMsg(''); } }, tr('delete')),
                    h('button', { type: 'button', style: S.btn, disabled: busy, title: tr('rollbackHint'), onClick: function () { setRollbackConfirm(i); setEditing(-1); setConfirm(-1); setMsg(''); } }, tr('rollback'))
                  )
                : null
        );
      }));

      return h('div', null,
        msg ? h('p', { style: S.ok }, msg) : null,
        error ? h('p', { style: S.err }, error) : null,
        body
      );
    }

    /* ---------- 左侧栏打开的主页面 ---------- */
    function MainPanel(props) {
      // root 作用域的 main 面板会自动收到 useSessions prop；即便拿不到也不会崩。
      var useSessions = props && props.useSessions;
      var result = useSessionList(useSessions);
      var snap = result.snap || {};
      var fatal = result.fatal || '';
      var ids = Array.isArray(snap.ids) ? snap.ids : [];
      var byId = snap.byId && typeof snap.byId === 'object' ? snap.byId : {};
      var stSel = React.useState(null); var selected = stSel[0], setSelected = stSel[1];
      var effective = selected && byId[selected] ? selected : (ids[0] || null);
      var stKey = React.useState(0); var keyTick = stKey[0], setKeyTick = stKey[1];

      var options = ids.map(function (id) {
        var row = byId[id] || {};
        return { id: id, label: row.displayTitle || row.title || id };
      });

      return h('div', { style: S.page, 'data-turn-editor': 'main' },
        h('h1', { style: S.h1 }, tr('guide.title')),
        h('p', { style: S.sub }, tr('subtitle')),
        fatal ? h('p', { style: S.err }, fatal) : null,
        h('div', { style: S.bar },
          h('select', {
            style: S.select, value: effective || '',
            onChange: function (e) { setSelected(e.target.value); }
          },
            options.length === 0 ? h('option', { value: '' }, tr('noSession')) : null,
            options.map(function (o) { return h('option', { key: o.id, value: o.id }, o.label); })
          ),
          h('button', { type: 'button', style: S.btn, onClick: function () { setKeyTick(keyTick + 1); } }, tr('refresh'))
        ),
        effective
          ? h(TurnListView, { key: effective + '-' + keyTick, sessionId: effective })
          : h('p', { style: S.status }, tr('noSession'))
      );
    }

    /* ---------- 右侧栏页签 ---------- */
    function TurnEditorBody(props) {
      var useTabInfo = props.useTabInfo;
      var info = useTabInfo ? useTabInfo() : null;
      var tab = info && info.tab ? info.tab : { actions: { bindCommands: function () { return function () {}; } } };
      var sessionId = props.sessionId;
      return h('div', { style: S.root, 'data-turn-editor': 'tab' },
        h('div', { style: S.head },
          h('h2', { style: S.h2 }, tr('header')),
          h('p', { style: S.desc }, tr('subtitle'))
        ),
        h(TurnListView, { sessionId: sessionId, signal: tab.signal })
      );
    }

    function TabTitle(props) {
      var useTabInfo = props.useTabInfo;
      var info = useTabInfo ? useTabInfo() : null;
      var tab = info && info.tab;
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        editorGlyph(15), (tab && tab.title) ? tab.title : tr('type.label')
      );
    }

    function HeaderButton() {
      return h('button', {
        type: 'button', title: tr('guide.title'), 'aria-label': tr('guide.title'),
        style: { padding: '4px 9px', borderRadius: 7, border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', font: 'inherit', fontSize: 12 },
        onClick: function () {
          try { ctx.sidebarRight.openTab(KIND, { replaceTab: false }); }
          catch (e) { console.error('turn-editor: openTab failed', e); }
        }
      }, tr('guide.title'));
    }

    /* ---------- 左栏入口图标 ---------- */
    function SidebarIcon(props) {
      var size = props && typeof props.size === 'number' ? props.size : 17;
      return editorGlyph(size);
    }

    var dicts = {
      zh: {
        'meta.title': '对话编辑', 'meta.description': '像 DeepSeek 手机版一样，对单次提问进行修改或删除（通过分支会话，不动原对话）。',
        'type.label': '对话编辑', 'guide.title': '对话编辑', 'guide.description': '修改或删除单次提问',
        'header': '本会话的提问', 'subtitle': '选择一次提问进行修改或删除。操作会创建一份新的分支会话，原对话保持不变。',
        'loading': '正在读取会话记录…', 'empty': '这个会话还没有提问。', 'noSession': '请先选择一个对话会话。',
        'turn': '第 {n} 次提问', 'edit': '修改', 'delete': '删除', 'refresh': '刷新',
        'editing': '编辑中…', 'deleting': '创建分支中…', 'editHint': '修改这条提问的文字，然后在分支会话中重新提问。',
        'confirm': '确认修改', 'cancel': '取消', 'deleteHint': '删除这条提问及其之后的全部对话（在新分支中进行），原对话不受影响。',
        'confirmDelete': '确认删除', 'done': '已创建分支会话并打开。', 'error': '操作失败：{message}',
        'rollback': '回退', 'rollbackHint': '回到发出这条提问之前的状态：在新分支会话中打开，不含这条提问及其后的对话。原对话和文件不会被修改。',
        'confirmRollback': '确认回退', 'rollingBack': '回退中…', 'rollbackDone': '已回退到该提问之前，并在新分支中打开。'
      },
      en: {
        'meta.title': 'Conversation Editor', 'meta.description': 'Edit or delete a single question like the DeepSeek mobile app, via forked sessions without touching the original.',
        'type.label': 'Conversation Editor', 'guide.title': 'Conversation Editor', 'guide.description': 'Edit or delete a single question',
        'header': 'Questions in this conversation', 'subtitle': 'Pick a question to edit or delete. Each action creates a new forked session; the original conversation is left untouched.',
        'loading': 'Loading conversation history…', 'empty': 'This conversation has no questions yet.', 'noSession': 'Select a conversation first.',
        'turn': 'Question {n}', 'edit': 'Edit', 'delete': 'Delete', 'refresh': 'Refresh',
        'editing': 'Editing…', 'deleting': 'Forking…', 'editHint': 'Edit the text of this question, then resend it in the forked session.',
        'confirm': 'Confirm edit', 'cancel': 'Cancel', 'deleteHint': 'Delete this question and everything after it (in a new fork). The original conversation is not affected.',
        'confirmDelete': 'Confirm delete', 'done': 'Fork created and opened.', 'error': 'Operation failed: {message}',
        'rollback': 'Rollback', 'rollbackHint': 'Go back to the state before this question was sent: opened in a new branch without this question and everything after it. The original conversation and files are not modified.',
        'confirmRollback': 'Confirm rollback', 'rollingBack': 'Rolling back…', 'rollbackDone': 'Rolled back to before this question and opened in a new branch.'
      }
    };

    function apply(context) {
      ctx = context;
      tr = bindTranslate(NS);
      var disposers = [];

      // 0) 多语言字典
      disposers.push(ctx.effect(function () { return ctx.locale.register(NS, dicts); }, 'turn-editor: dictionaries'));

      // 1) 左侧栏直接入口 + 主页面（与 Token 统计同款）
      disposers.push(ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register(
          { name: 'sidebar.panellist', id: 'turn-editor', order: 25, label: function () { return tr('guide.title'); } },
          SidebarIcon
        );
      }));
      disposers.push(ctx.slots.inject('main', function () {
        return ctx.slots.register({ name: 'main', key: PANEL_KEY }, MainPanel);
      }));

      // 2) 右侧栏页签类型 + 正文 + 标题
      var definition = {
        id: TAB_ID, kind: KIND,
        title: function () { return tr('type.label'); },
        guide: [{
          id: 'turn-editor', commandId: 'turn-editor.open', order: 20,
          title: function () { return tr('guide.title'); },
          description: function () { return tr('guide.description'); },
          icon: SidebarIcon
        }]
      };
      disposers.push(ctx.effect(function () { return ctx.sidebarRightTabs.register(definition); }, 'turn-editor: tab type'));
      disposers.push(ctx.effect(function () {
        return ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NS, inject: helpers }, TurnEditorBody);
        });
      }, 'turn-editor: tab body'));
      disposers.push(ctx.effect(function () {
        return ctx.slots.inject('sidebar.right.pane.tab.title', function () {
          return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: NS }, TabTitle);
        });
      }, 'turn-editor: tab title'));

      // 3) 对话标题栏快捷按钮
      disposers.push(ctx.effect(function () {
        return ctx.slots.inject('conversation.session.header.utilities', function () {
          return ctx.slots.register(
            { name: 'conversation.session.header.utilities', id: 'turn-editor.open', order: 60, label: function () { return tr('guide.title'); }, locale: NS },
            HeaderButton
          );
        });
      }, 'turn-editor: header entry'));

      return function () {
        for (var i = 0; i < disposers.length; i += 1) {
          try { disposers[i](); } catch (e) { console.error('turn-editor dispose', e); }
        }
      };
    }

    exports.apply = apply;
    exports.inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'uiWorkspace', 'remote'];
    return module.exports;
  }
});
