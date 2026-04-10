// Notes app — container that manages a list of notes.
// Each note's content is stored in env.fs as notes/{id}.txt.
// Editing delegates to view.notes.editor via params-as-identity.
module.exports = {
  init(env) {
    initState(env, {
      notes: [],       // [{id, title, modified}] — metadata only
      query: '',
      listScroll: 0,
      nextId: 1,
      activeId: null   // non-null = editing this note
    })
  },

  render(ctx, env) {
    var s = env.state
    var W = env.w, H = env.h

    if (s.activeId !== null) {
      this._renderEdit(ctx, env)
    } else {
      this._renderList(ctx, env)
    }
  },

  _renderList: function(ctx, env) {
    var s = env.state
    var W = env.w, H = env.h

    if (handleBack(env)) return

    ctx.clear('#ffffff')
    ctx.setColor('#000000')

    var y = drawHeader(ctx, env, 'NOTES')
    y += GAP

    // Search/create field
    var fieldH = 36
    if (env.input.key === 'Backspace') {
      s.query = s.query.slice(0, -1)
      s.listScroll = 0
    } else if (env.input.key === 'Enter') {
      var filtered = this._filter(s.notes, s.query)
      if (filtered.length > 0) {
        s.activeId = filtered[0].id
      } else if (s.query.length > 0) {
        var id = s.nextId++
        var note = { id: id, title: s.query, modified: Date.now() }
        s.notes.push(note)
        // Create file with title as first line
        env.fs.write('notes/' + id + '.txt', s.query + '\n')
        s.query = ''
        s.activeId = id
      }
      return
    } else if (env.input.key === 'ArrowDown') {
      s.listScroll++
    } else if (env.input.key === 'ArrowUp') {
      if (s.listScroll > 0) s.listScroll--
    } else if (env.input.text) {
      s.query += env.input.text
      s.listScroll = 0
    }

    drawTextField(ctx, env, s.query, PAD, y, W - PAD * 2, fieldH, 'search', {
      focused: true, placeholder: 'Search or create...'
    })
    y += fieldH + GAP * 2

    // Filter and sort
    var filtered = this._filter(s.notes, s.query)
    filtered.sort(function(a, b) { return b.modified - a.modified })

    // Draw note list
    var itemH = 52
    var maxVisible = Math.floor((H - y) / itemH)
    var scroll = Math.min(s.listScroll, Math.max(0, filtered.length - maxVisible))
    s.listScroll = scroll

    ctx.clip(0, y, W, H - y)

    if (filtered.length === 0 && s.query.length > 0) {
      ctx.setFont(FONT.body)
      ctx.setColor('#888888')
      centerText(ctx, 'Enter to create "' + s.query + '"', y + 20, W)
      ctx.setColor('#000000')
    }

    var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
    for (var i = scroll; i < filtered.length && i < scroll + maxVisible + 1; i++) {
      var note = filtered[i]
      var iy = y + (i - scroll) * itemH
      var isPressed = pressing(env, 0, iy, W, itemH)

      if (isPressed) {
        ctx.fillRect(0, iy, W, itemH)
        ctx.setColor('#ffffff')
      }

      // Title
      ctx.setFont(FONT.body)
      ctx.fillText(note.title || 'Untitled', PAD, iy + 6)

      // Date
      ctx.setFont(FONT.label)
      var d = new Date(note.modified)
      rightText(ctx, months[d.getMonth()] + ' ' + d.getDate(), iy + 8, W)

      if (isPressed) ctx.setColor('#000000')

      // Separator
      ctx.fillRect(PAD, iy + itemH - 1, W - PAD * 2, 1)

      // Tap to open
      if (tapped(env, 0, iy, W, itemH)) {
        s.activeId = note.id
        ctx.unclip()
        return
      }
    }

    ctx.unclip()
    env.timer(500 - (Date.now() % 500) + 10)
  },

  _renderEdit: function(ctx, env) {
    var s = env.state
    var W = env.w, H = env.h
    var note = this._findNote(s.notes, s.activeId)
    if (!note) { s.activeId = null; return }

    // Back to list
    if (env.input.key === 'Escape' || tapped(env, 0, 0, 120, 48)) {
      // Re-read title from file
      var content = env.fs.read('notes/' + note.id + '.txt')
      if (content) {
        var lines = content.split('\n')
        for (var i = 0; i < lines.length; i++) {
          var tr = lines[i].replace(/^#+\s*/, '')
          if (tr.length > 0) { note.title = tr; break }
        }
        note.modified = Date.now()
      }
      s.activeId = null
      return
    }

    // Delete
    if (tapped(env, W - PAD - 50, PAD - 4, 50, 28)) {
      for (var i = 0; i < s.notes.length; i++) {
        if (s.notes[i].id === s.activeId) { s.notes.splice(i, 1); break }
      }
      env.close('view.notes.editor@full()', { noteId: s.activeId })
      s.activeId = null
      return
    }

    ctx.clear('#ffffff')
    ctx.setColor('#000000')

    // Header
    var y = PAD
    ctx.setFont(FONT.back)
    var backIsPressed = pressing(env, 0, 0, 120, 48)
    if (backIsPressed) {
      ctx.fillRect(0, 0, 120, 48)
      ctx.setColor('#ffffff')
    }
    drawIcon(ctx, 'back', PAD, y - 2, 16, 20)
    ctx.fillText('Back', PAD + 18, y)
    if (backIsPressed) ctx.setColor('#000000')

    // Title centered
    ctx.setFont(FONT.title)
    var dispTitle = note.title || 'Untitled'
    if (dispTitle.length > 20) dispTitle = dispTitle.slice(0, 20) + '...'
    var ttm = ctx.measureText(dispTitle)
    ctx.fillText(dispTitle, Math.floor((W - ttm.width) / 2), y)

    // DEL button
    ctx.setFont(FONT.label)
    drawButton(ctx, env, 'DEL', W - PAD - 50, y - 4, 50, 28)

    y += ttm.height + GAP
    ctx.fillRect(PAD, y, W - PAD * 2, RULE)
    y += RULE + GAP

    // Render the editor instance — fills remaining space
    env.render('view.notes.editor@full()', {
      params: { noteId: s.activeId },
      x: 0, y: y, w: W, h: H - y
    })
  },

  _findNote: function(notes, id) {
    for (var i = 0; i < notes.length; i++) {
      if (notes[i].id === id) return notes[i]
    }
    return null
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
