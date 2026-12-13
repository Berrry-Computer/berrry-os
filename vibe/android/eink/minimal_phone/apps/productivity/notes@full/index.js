// Notes app — container that manages a list of notes.
// Each note's content is stored in env.fs as notes/{id}.txt.
// Editing delegates to view.notes.editor via params-as-identity.
// One starter note on the very first launch, so the app opens on something to
// read instead of an empty list. Seeded once (starterSeeded), never re-added:
// deleting it is the expected way to finish reading it.
var STARTER_TITLE = 'Welcome to Berrry OS'
var PAGE_LIMIT = 32
var STARTER_BODY = [
  '# Welcome to Berrry OS',
  '',
  'Every screen on this device is a small JavaScript widget. Edit one, save it, and it redraws right away: hot reload, no build step.',
  '',
  'Widget files live in apps/, widgets/, controls/ and lib/ under vibe/android/eink/minimal_phone (the Berrry OS extension folder on a Kindle).',
  '',
  'Open Terminal from the home screen to edit files, run git, or start Claude Code / Codex.',
  '',
  'This is a starter note. Tap Delete above to remove it once you have read it.',
  ''
].join('\n')

function seedStarter(env) {
  var s = env.state
  if (s.starterSeeded || (s.notes && s.notes.length)) { s.starterSeeded = true; return }
  var id = s.nextId++
  s.notes.push({ id: id, title: STARTER_TITLE, modified: Date.now() })
  env.fs.write('notes/' + id + '.txt', STARTER_BODY)
  s.starterSeeded = true
}

// Hosts whose keyboard is drawn over the screen (Kindle overlay, a touch-only
// phone's IME) open on the list and focus the field only when it is tapped:
// focusing it on launch put a keyboard over half the list before the user
// asked for one. With a hardware keyboard (MP01) the field stays focused so
// typing works immediately.
function softKeyboardHost(env) {
  var caps = env.capabilities
  if (caps && caps.overlayKeyboard) return true
  return !!(env.system && env.system.hardwareKeyboard === false)
}
function fieldFocusOpt(env) { return softKeyboardHost(env) ? undefined : true }

module.exports = {
  init(env) {
    initState(env, {
      notes: [],       // [{id, title, modified}] — metadata only
      query: '',
      listScroll: 0,
      nextId: 1,
      activeId: null,  // non-null = editing this note
      starterSeeded: false
    })
    // Never reopen with the soft keyboard up from a previous session, whether
    // on the list or inside a note.
    if (softKeyboardHost(env)) { env.state.focus = null; env.state.keyboardOpen = false }
    // Existing notebooks retain their notes; a new notebook starts empty.
    env.state.starterSeeded = true
  },

  // Input is handled here; render() is draw-only. Note rows are addressed by
  // hitZone id ('note:<id>') instead of render-time geometry tests.
  onInput(events, env) {
    var self = this
    return eachInputEvent(env, events, function() {
      return env.state.activeId !== null ? self._editInput(env) : self._listInput(env)
    })
  },

  _listInput: function(env) {
    var s = env.state
    var dirty = false

    // An open soft keyboard closes on Back before the screen does.
    if (s.focus === 'search' && softKeyboardHost(env) &&
        (env.input.key === 'Escape' || env.input.key === 'Back' || env.input.hit === 'back_btn')) {
      s.focus = null
      env.hideKeyboard && env.hideKeyboard()
      return claimed()
    }

    if (handleBack(env)) return true

    if (env.input.key === 'ArrowDown') { s.listScroll++; dirty = true }
    else if (env.input.key === 'ArrowUp' && s.listScroll > 0) { s.listScroll--; dirty = true }

    var field = fieldInput(env, s, 'query', { id: 'search', focused: fieldFocusOpt(env) })
    if (field.changed) { s.listScroll = 0; dirty = true }
    if (field.repaint) dirty = true
    if (field.submitted) {
      var filtered = this._filter(s.notes, s.query)
      if (filtered.length > 0) {
        s.activeId = filtered[0].id
        s.keyboardOpen = true
      } else if (s.query.length > 0 && s.notes.length < PAGE_LIMIT) {
        var id = s.nextId++
        s.notes.push({ id: id, title: s.query, modified: Date.now() })
        env.fs.write('notes/' + id + '.txt', s.query + '\n')
        s.query = ''
        s.activeId = id
        s.keyboardOpen = true
      } else if (s.query.length > 0) {
        s.notebookFull = true
      }
      return true
    }

    var hit = env.input.hit
    if (hit && hit.indexOf('note:') === 0) {
      s.activeId = parseInt(hit.slice(5))
      // Soft keyboard: open the note to read; a tap in the body (or Keys)
      // raises the keyboard. Hardware keyboard: ready to type at once.
      s.keyboardOpen = !softKeyboardHost(env)
      s.focus = null
      return true
    }

    return dirty
  },

  _editInput: function(env) {
    var s = env.state
    var note = this._findNote(s.notes, s.activeId)
    if (!note) { s.activeId = null; return true }

    if (backPressed(env)) {
      var content = env.fs.read('notes/' + note.id + '.txt')
      if (content) {
        var lines = content.split('\n')
        for (var i = 0; i < lines.length; i++) {
          var tr = lines[i].replace(/^#+\s*/, '')
          if (tr.length > 0) { note.title = tr; break }
        }
        note.modified = Date.now()
      }
      s.keyboardOpen = false
      env.hideKeyboard && env.hideKeyboard()
      s.activeId = null
      return claimed()
    }

    if (env.input.hit === 'del_note') {
      for (var j = 0; j < s.notes.length; j++) {
        if (s.notes[j].id === s.activeId) { s.notes.splice(j, 1); break }
      }
      env.close('view.notes.editor@full()', { noteId: s.activeId })
      s.keyboardOpen = false
      env.hideKeyboard && env.hideKeyboard()
      s.activeId = null
      return true
    }

    if (env.input.hit === 'kbd:hide') {
      s.keyboardOpen = false
      env.hideKeyboard && env.hideKeyboard()
      return true
    }

    if (env.input.hit === 'show_keyboard') {
      s.keyboardOpen = true
      env.showKeyboard && env.showKeyboard('text')
      env.timer(250)
      return true
    }

    var touch = env.input.touch || {}
    if (touch.active && (touch.type === 'tap' || touch.type === 'hold')) {
      s.keyboardOpen = true
      env.showKeyboard && env.showKeyboard('text')
    }

    // The editor child still reads env.input during its own render.
    return true
  },

  render(ctx, env) {
    var s = env.state
    var W = env.w, H = env.h

    this._consumeAddRequest(env)

    if (s.activeId !== null) {
      this._renderEdit(ctx, env)
    } else {
      this._renderList(ctx, env)
    }
  },

  _renderList: function(ctx, env) {
    var s = env.state
    var W = env.w, H = env.h

    ctx.clear('#FFFFFF')
    ctx.setColor('#000000')

    var ly = layoutY(drawHeader(ctx, env, 'Notebook'))

    // A compact binder spine and index tabs evoke an organizer while leaving
    // room for the search field and the actual pages on small screens.
    var coverH = Math.max(uiPx(env, 90), uiMinTouchPx(env) * 2)
    var coverY = ly.reserve(coverH)
    ctx.setColor('#000000')
    ctx.fillRect(PAD, coverY, W - PAD * 2, coverH)
    ctx.setColor('#FFFFFF')
    ctx.fillRect(PAD + GAP * 3, coverY + GAP * 2, W - PAD * 2 - GAP * 5, coverH - GAP * 4)
    ctx.setColor('#000000')
    ctx.setFont(FONT.section)
    ctx.fillText('ORGANIZER', PAD + GAP * 5, coverY + GAP * 4)
    ctx.setFont(FONT.small)
    ctx.fillText(s.notes.length >= PAGE_LIMIT ? 'Full · 32 pages' : s.notes.length + ' / ' + PAGE_LIMIT + ' pages used', PAD + GAP * 5, coverY + coverH - GAP * 5)
    ly.gap(GAP * 2)

    var tabH = Math.max(uiPx(env, 28), FONT.small + GAP * 2)
    var tabY = ly.reserve(tabH)
    var tabW = Math.floor((W - PAD * 2) / 3)
    ctx.setColor('#000000')
    ctx.fillRect(PAD, tabY, tabW, tabH)
    ctx.setColor('#FFFFFF')
    ctx.setFont(FONT.small)
    ctx.fillText('NOTES', PAD + GAP * 2, midTextY(ctx, tabY, tabH))
    ctx.setColor('#000000')
    ctx.strokeRect(PAD + tabW, tabY, tabW * 2, tabH)
    ctx.fillText('INDEX', PAD + tabW + GAP * 2, midTextY(ctx, tabY, tabH))
    ctx.fillRect(PAD, tabY + tabH - RULE, W - PAD * 2, RULE)

    // Search/create field (round 4: the todo field's natural height)
    var fieldH = Math.max(uiPx(env, 44), uiMinTouchPx(env) - GAP)
    var fy = ly.reserve(fieldH)
    inputField(ctx, env, s, 'query', {
      id: 'search',
      x: PAD,
      y: fy,
      w: W - PAD * 2,
      h: fieldH,
      focused: fieldFocusOpt(env),
      managed: true,
      placeholder: 'Page title or search...'
    })

    // drawTextField only paints its placeholder while unfocused -- so an empty
    // focused field showed as a bare box. Draw the hint here, clear of the
    // caret (an unfocused field already shows the placeholder).
    if (!s.query && (!softKeyboardHost(env) || s.focus === 'search')) {
      // Same gray hint the stdlib field draws.
      drawFieldPlaceholder(ctx, 'Page title or search...', PAD + GAP * 2, fy, W - PAD * 2 - GAP * 3, fieldH, { env: env })
    }

    ly.gap(GAP * 2)

    // Filter and sort
    var filtered = this._filter(s.notes, s.query)
    filtered.sort(function(a, b) { return b.modified - a.modified })

    // Draw note list. Round 4: 56dp rows (a natural size, never stretched),
    // the title truncated clear of a plain date caption on the right margin.
    var itemH = Math.max(uiPx(env, 56), uiMinTouchPx(env))
    var maxVisible = Math.floor((H - ly.y) / itemH)
    var scroll = Math.min(s.listScroll, Math.max(0, filtered.length - maxVisible))
    s.listScroll = scroll

    ctx.clip(0, ly.y, W, H - ly.y)

    if (filtered.length === 0 && s.query.length > 0) {
      ctx.setFont(FONT.body)
      centerText(ctx, s.notes.length >= PAGE_LIMIT ? 'Notebook full — 32 pages' : 'Press Enter to make a page', ly.y + PAD, W)
    } else if (filtered.length === 0) {
      drawEmptyState(ctx, env, ly.y, {
        title: 'A fresh notebook',
        body: 'Type a page title above and press Enter to begin. Your pages are saved as plain text.'
      })
    }

    var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
    for (var i = scroll; i < filtered.length && i < scroll + maxVisible + 1; i++) {
      var note = filtered[i]
      var iy = ly.y + (i - scroll) * itemH
      var isPressed = pressing(env, 0, iy, W, itemH)

      if (isPressed) {
        ctx.fillRect(0, iy, W, itemH)
        ctx.setColor('#FFFFFF')
      }

      var d = new Date(note.modified)
      var dateStr = months[d.getMonth()] + ' ' + d.getDate()
      ctx.setFont(FONT.small)
      var dateW = ctx.measureText(dateStr).width
      ctx.fillText(dateStr, W - PAD - dateW, midTextY(ctx, iy, itemH - RULE))

      ctx.setFont(FONT.body)
      ctx.fillText(truncateText(ctx, note.title || 'Untitled', W - PAD * 2 - dateW - GAP * 6), PAD + GAP * 3,
                   midTextY(ctx, iy, itemH - RULE))

      if (isPressed) ctx.setColor('#000000')

      // A punched margin and ruled rows suggest loose-leaf organizer pages.
      ctx.fillRect(PAD, iy + itemH - RULE, W - PAD * 2, RULE)
      ctx.strokeRect(PAD + GAP, iy + Math.floor(itemH / 2) - GAP / 2, GAP, GAP)

      env.hitZone(0, iy, W, itemH, 'note:' + note.id)
    }

    ctx.unclip()
    // The 2Hz tick only drives the text cursor blink. On the Kindle a full
    // repaint twice a second is visible flicker and pointless battery drain,
    // so blink only where the panel can keep up.
    if (!isEinkSlow(env)) env.timer(500 - (Date.now() % 500) + 10)
  },

  _renderEdit: function(ctx, env) {
    var s = env.state
    var W = env.w, H = env.h
    var note = this._findNote(s.notes, s.activeId)
    if (!note) { s.activeId = null; return }

    if (s.keyboardOpen && env.showKeyboard) env.showKeyboard('text')

    ctx.clear('#FFFFFF')
    ctx.setColor('#000000')

    var dispTitle = note.title || 'Untitled'
    if (dispTitle.length > 20) dispTitle = dispTitle.slice(0, 20) + '...'
    // Round 4: Keys and Delete are header actions (right of the bold title,
    // which drawHeader truncates to fit), not keys pasted over the header.
    var ly = layoutY(drawHeader(ctx, env, dispTitle, {
      actions: [{ label: 'Delete', id: 'del_note' }, { label: 'Keys', id: 'show_keyboard' }]
    }))

    env.render('view.notes.editor@full()', {
      params: { noteId: s.activeId },
      x: 0, y: ly.y, w: W, h: H - ly.y
    })
  },

  _findNote: function(notes, id) {
    for (var i = 0; i < notes.length; i++) {
      if (notes[i].id === id) return notes[i]
    }
    return null
  },

  _consumeAddRequest: function(env) {
    var req = env.cacheShared('notes.addRequest')
    if (!req) return

    // Clear first so a render failure cannot create the same note twice.
    env.cacheShared('notes.addRequest', null)

    var s = env.state
    if (!s.notes) s.notes = []
    if (!s.nextId) s.nextId = 1
    if (s.notes.length >= PAGE_LIMIT) { s.notebookFull = true; return }

    var id = s.nextId
    while (this._findNote(s.notes, id)) id++
    s.nextId = id + 1

    var title = req.title || 'New note'
    var body = req.body || ''
    s.notes.push({ id: id, title: title, modified: Date.now() })
    env.fs.write('notes/' + id + '.txt', body)
    s.query = ''
    s.listScroll = 0
    s.activeId = id
    s.keyboardOpen = true
  },

  _filter: function(notes, query) {
    if (!query || query.length === 0) return notes.slice()
    var q = query.toLowerCase()
    var result = []
    for (var i = 0; i < notes.length; i++) {
      if ((notes[i].title || '').toLowerCase().indexOf(q) >= 0) result.push(notes[i])
    }
    return result
  },

  destroy(env) { env.cancelTimers() }
}
