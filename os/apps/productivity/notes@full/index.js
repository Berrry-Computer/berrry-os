// Notes app — container that manages a list of notes.
// Each note's content is stored in env.fs as notes/{id}.txt.
// Editing delegates to view.notes.editor via params-as-identity.
// The list is styled as a paper organizer (binder cover, NOTES / INDEX tabs,
// punched loose-leaf rows) with a fixed number of pages: past PAGE_LIMIT the
// field still searches but Enter no longer adds a page. A new notebook starts
// empty (no starter note); notes already saved, a starter included, stay.
var PAGE_LIMIT = 32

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
      activeId: null   // non-null = editing this note
    })
    // Never reopen with the soft keyboard up from a previous session, whether
    // on the list or inside a note.
    if (softKeyboardHost(env)) { env.state.focus = null; env.state.keyboardOpen = false }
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

    var field = fieldInput(env, s, 'query', { id: 'search', focused: fieldFocusOpt(env), prose: true })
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
      env.showKeyboard && env.showKeyboard('prose')
      env.timer(250)
      return true
    }

    var touch = env.input.touch || {}
    if (touch.active && (touch.type === 'tap' || touch.type === 'hold')) {
      s.keyboardOpen = true
      env.showKeyboard && env.showKeyboard('prose')
    }

    // The editor child gets the keys (it holds focus) during its render.
    return true
  },

  // Retained tree (uiTreeMode) for the list: header, the search/create field
  // (its own card) and the rows. The note editor (a child widget that reads
  // input while it renders, with the keyboard up) stays immediate: layout()
  // is null while a note is open.
  // Home search opened a note: cacheShared('notesOpen') = its id.
  _takeOpenRequest(env) {
    var id = env.cacheShared && env.cacheShared('notesOpen')
    if (id == null) return
    env.cacheShared('notesOpen', null)
    var s = env.state
    if (!this._findNote(s.notes, id)) return
    s.activeId = id
    s.keyboardOpen = !softKeyboardHost(env)
    s.focus = null
  },

  layout(env) {
    this._takeOpenRequest(env)
    if (!uiTreeMode(env)) return null
    this._consumeAddRequest(env)
    if (env.state.activeId !== null) return null
    return this._listTree(env)
  },

  render(ctx, env) {
    this._takeOpenRequest(env)
    var s = env.state

    this._consumeAddRequest(env)

    if (s.activeId !== null) {
      this._renderEdit(ctx, env)
    } else {
      ctx.clear(THEME.bg)
      if (!uiTreeMode(env)) uiPaintTree(ctx, env, this._listTree(env))
      else if (notesFieldFocused(env) && env.showKeyboard) env.showKeyboard('prose')
    }
  },

  _listTree: function(env) {
    var self = this
    var s = env.state
    var W = env.w, H = env.h
    var kids = [ui.header(env, 'Notebook')]
    var y = uiHeaderSlots(env, 'Notebook').top
    var full = s.notes.length >= PAGE_LIMIT

    // A compact binder cover and index tabs evoke an organizer while leaving
    // room for the field and the pages themselves on small screens.
    var coverH = Math.max(uiPx(env, 90), uiMinTouchPx(env) * 2)
    var coverY = y
    var used = full ? 'Full · ' + PAGE_LIMIT + ' pages' : s.notes.length + ' / ' + PAGE_LIMIT + ' pages used'
    kids.push(notesCard('cover', 0, coverY, W, coverH, [W, coverY, coverH, used], function(ctx) {
      ctx.fillRect(PAD, coverY, W - PAD * 2, coverH)
      var inX = PAD + GAP * 3, inY = coverY + GAP * 2
      var inW = W - PAD * 2 - GAP * 5, inH = coverH - GAP * 4
      ctx.setColor(THEME.bg)
      ctx.fillRect(inX, inY, inW, inH)
      ctx.setColor(THEME.ink)
      ctx.setFont(FONT.section, 'bold')
      ctx.fillText('ORGANIZER', inX + GAP * 2, inY + GAP)
      ctx.setFont(FONT.small)
      ctx.fillText(used, inX + GAP * 2, inY + inH - GAP - FONT.small)
    }))
    y += coverH + GAP * 2

    // Tabs: NOTES (this list, filled) and INDEX (decoration only).
    var tabH = Math.max(uiPx(env, 28), FONT.small + GAP * 2)
    var tabY = y
    kids.push(notesCard('tabs', 0, tabY, W, tabH, [W, tabY, tabH], function(ctx) {
      var tabW = Math.floor((W - PAD * 2) / 3)
      ctx.fillRect(PAD, tabY, tabW, tabH)
      ctx.setFont(FONT.small)
      ctx.setColor(THEME.bg)
      ctx.fillText('NOTES', PAD + GAP * 2, midTextY(ctx, tabY, tabH))
      ctx.setColor(THEME.ink)
      ctx.setLineWidth(RULE)
      ctx.strokeRect(PAD + tabW, tabY, W - PAD * 2 - tabW, tabH)
      ctx.setLineWidth(1)
      ctx.fillText('INDEX', PAD + tabW + GAP * 2, midTextY(ctx, tabY, tabH))
      ctx.fillRect(PAD, tabY + tabH - RULE, W - PAD * 2, RULE)
    }))
    y += tabH + GAP

    // Search/create field (round 4: the todo field's natural height)
    var fieldH = Math.max(uiPx(env, 44), uiMinTouchPx(env) - GAP)
    var fy = y
    y += fieldH
    var hint = !s.query && (!softKeyboardHost(env) || s.focus === 'search')
    kids.push(notesCard('field', 0, fy, W, fieldH, [s.query, notesFieldFocused(env), hint, W, fy, fieldH,
        env.cache('_fieldSelection:search') || null, env.cache('_fieldCursor:search') || null,
        env.input.pressed], function(ctx) {  // lint-render-input: allow
      // The field draws in the font drawHeader left set (title, bold).
      ctx.setFont(FONT.title, 'bold')
      inputField(ctx, env, s, 'query', {
        id: 'search',
        x: PAD,
        y: fy,
        w: W - PAD * 2,
        h: fieldH,
        focused: fieldFocusOpt(env),
        managed: true,
        prose: true,
        placeholder: 'Page title or search...'
      })

      // drawTextField only paints its placeholder while unfocused -- so an empty
      // focused field showed as a bare box. Draw the hint here, clear of the
      // caret (an unfocused field already shows the placeholder).
      if (hint) {
        // Same gray hint the stdlib field draws.
        drawFieldPlaceholder(ctx, 'Page title or search...', PAD + GAP * 2, fy, W - PAD * 2 - GAP * 3, fieldH, { env: env })
      }
    }))

    y += GAP * 2

    // Filter and sort
    var filtered = this._filter(s.notes, s.query)
    filtered.sort(function(a, b) { return b.modified - a.modified })

    // Draw note list. Round 4: 56dp rows (a natural size, never stretched),
    // the title truncated clear of a plain date caption on the right margin.
    var itemH = Math.max(uiPx(env, 56), uiMinTouchPx(env))
    var maxVisible = Math.floor((H - y) / itemH)
    var scroll = Math.min(s.listScroll, Math.max(0, filtered.length - maxVisible))
    s.listScroll = scroll
    var listY = y

    kids.push(notesCard('rows', 0, listY, W, H - listY,
      [filtered, s.query, scroll, W, H, listY, full, env.input.pressed], function(ctx) {  // lint-render-input: allow
      if (filtered.length === 0 && s.query.length > 0) {
        ctx.setFont(FONT.body)
        centerText(ctx, full ? 'Notebook full: ' + PAGE_LIMIT + ' pages' : 'Press Enter to make a page', listY + PAD, W)
      } else if (filtered.length === 0) {
        drawEmptyState(ctx, env, listY, {
          title: 'A fresh notebook',
          body: 'Type a page title above and press Enter to begin. Your pages are saved as plain text.'
        })
      }

      var months = MONTH_ABBR
      for (var i = scroll; i < filtered.length && i < scroll + maxVisible + 1; i++) {
        var note = filtered[i]
        var iy = listY + (i - scroll) * itemH
        var isPressed = pressing(env, 0, iy, W, itemH)

        if (isPressed) {
          ctx.fillRect(0, iy, W, itemH)
          ctx.setColor(THEME.bg)
        }

        var d = new Date(note.modified)
        var dateStr = months[d.getMonth()] + ' ' + d.getDate()
        ctx.setFont(FONT.small)
        var dateW = ctx.measureText(dateStr).width
        ctx.fillText(dateStr, W - PAD - dateW, midTextY(ctx, iy, itemH - RULE))

        ctx.setFont(FONT.body)
        ctx.fillText(truncateText(ctx, note.title || 'Untitled', W - PAD * 2 - dateW - GAP * 6), PAD + GAP * 3,
                     midTextY(ctx, iy, itemH - RULE))

        // A punched hole in the margin and a ruled line: loose-leaf pages.
        ctx.strokeRect(PAD + GAP, iy + Math.floor((itemH - RULE) / 2) - GAP / 2, GAP, GAP)

        if (isPressed) ctx.setColor(THEME.ink)

        ctx.fillRect(PAD, iy + itemH - RULE, W - PAD * 2, RULE)

        env.hitZone(0, iy, W, itemH, 'note:' + note.id)
      }
    }))

    // The 2Hz tick only drives the text cursor blink. On the Kindle a full
    // repaint twice a second is visible flicker and pointless battery drain,
    // so blink only where the panel can keep up.
    if (!isEinkSlow(env)) env.timer(500 - (Date.now() % 500) + 10)
    return ui.zstack({ key: 'notes' }, kids)
  },

  _renderEdit: function(ctx, env) {
    var s = env.state
    var W = env.w, H = env.h
    var note = this._findNote(s.notes, s.activeId)
    if (!note) { s.activeId = null; return }

    if (s.keyboardOpen && env.showKeyboard) env.showKeyboard('prose')

    ctx.clear(THEME.bg)
    ctx.setColor(THEME.ink)

    var dispTitle = note.title || 'Untitled'
    if (dispTitle.length > 20) dispTitle = dispTitle.slice(0, 20) + '...'
    // Round 4: Keys and Delete are header actions (right of the bold title,
    // which drawHeader truncates to fit), not keys pasted over the header.
    var ly = layoutY(drawHeader(ctx, env, dispTitle, {
      actions: [{ label: 'Delete', id: 'del_note' }, { label: 'Keys', id: 'show_keyboard' }]
    }))

    // focus: the editor owns the keyboard from the moment it opens, with or
    // without a tap (the Minimal Phone types into it straight away). It
    // declines Escape / Back / kbd:hide, which bubble back to _editInput.
    env.render('view.notes.editor@full()', {
      params: { noteId: s.activeId },
      x: 0, y: ly.y, w: W, h: H - ly.y, focus: true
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
    if (s.notes.length >= PAGE_LIMIT) { env.log('notes: notebook full (' + PAGE_LIMIT + ' pages), add request dropped'); return }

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

function notesFieldFocused(env) {
  return fieldFocusOpt(env) === true || env.state.focus === 'search'
}

// A retained card in widget coordinates: white under the old draw code (so
// text blends onto paper exactly as it did in the frame), its hit zones kept.
function notesCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true, deps: deps,
    transition: _UI_CUT,
    draw: function(c) {
      c.setColor(THEME.bg)
      c.fillRect(x, y, w, h)
      c.setColor(THEME.ink)
      draw(c)
    }
  }).enter({ opacity: 1, scale: 1 })
}
