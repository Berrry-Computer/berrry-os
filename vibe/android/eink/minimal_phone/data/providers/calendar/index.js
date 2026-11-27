// Calendar ContentProvider
//
// Reads/writes the Android CalendarProvider (content://com.android.calendar).
// On a phone signed into a Google account the Google sync adapter populates
// this same provider, so listing events here returns Google Calendar events
// for free, two-way, with no OAuth in our code.
//
// Requires READ_CALENDAR / WRITE_CALENDAR in AndroidManifest.xml (added
// alongside this provider). Until the APK is rebuilt with those, every call
// rejects with a permission error — the widget shows a "grant access" state.
//
// Usage:
//   var cal = require('./calendar');
//   cal.listCalendars(env)
//     -> Promise<[{id, name, account, color, tz, writable, visible}]>
//   cal.listEvents(env, {start, end})        // epoch ms range
//     -> Promise<[{id, eventId, calId, title, start, end, allDay, location, desc}]>
//   cal.addEvent(env, {calId, title, start, end, allDay, location, tz, desc})
//     -> Promise<eventId>
//   cal.removeEvent(env, eventId)
//     -> Promise<rowsAffected>
//
// `id` on a listEvents row is the instance event_id (same as the Events._ID);
// pass it straight to removeEvent.
//
// Access and store facts (widget-facing; the store differs per host):
//   cal.available(env)          -> bool   a calendar store exists (Android
//                                         CalendarProvider via env.jni, iOS
//                                         EventKit via env.calendar; Kindle no)
//   cal.storeManaged(env)       -> bool   the host store asks for access by
//                                         itself and publishes a revision (iOS)
//   cal.revision(env)           -> any    store revision; null when the store
//                                         publishes none (Android: observe)
//   cal.deviceTimezone(env, cb) -> cb(ianaId | null)   synchronous on iOS
//   cal.checkAccess(env, cb)    -> cb(granted)  READ+WRITE_CALENDAR
//   cal.requestAccess(env, cb)  -> cb(err)      raise the system dialog

var content = require('./_content.js');
var android = require('./_android.js');

function storeManaged(env) {
  return !!env.calendar;
}

function available(env) {
  return storeManaged(env) || hasJni(env, 'calendarProvider');
}

function revision(env) {
  return storeManaged(env) ? env.calendar.revision() : null;
}

function deviceTimezone(env, cb) {
  if (storeManaged(env)) { cb(env.calendar.timezone()); return; }
  if (!hasJni(env)) { cb(null); return; }
  android.deviceTimezone(env, cb);
}

function checkAccess(env, cb) {
  if (storeManaged(env)) { cb(true); return; }
  if (!hasJni(env, 'calendarProvider')) { cb(false); return; }
  android.hasCalendarPermission(env, env.jni.getActivity(), cb);
}

function requestAccess(env, cb) {
  if (storeManaged(env)) { cb(null); return; }
  if (!hasJni(env, 'calendarProvider')) { cb('unavailable'); return; }
  android.requestCalendarPermission(env, env.jni.getActivity(), cb);
}

var CALENDARS_URI = 'content://com.android.calendar/calendars';
var EVENTS_URI    = 'content://com.android.calendar/events';
// Instances expands recurring events into concrete occurrences. The query
// window is baked into the path as /when/<beginMs>/<endMs>.
var INSTANCES_BASE = 'content://com.android.calendar/instances/when';

// CalendarContract.Calendars column names.
var CAL_COLS = ['_id', 'calendar_displayName', 'account_name',
                'calendar_color', 'calendar_timezone',
                'calendar_access_level', 'visible'];
// CAL_ACCESS_CONTRIBUTOR — minimum level that may insert events.
var CAL_ACCESS_CONTRIBUTOR = 500;

// CalendarContract.Instances column names (Instances inherits Events cols
// plus begin/end/event_id).
var INST_COLS = ['event_id', 'begin', 'end', 'title', 'allDay',
                 'eventLocation', 'calendar_id', 'description'];

function n(v) { var x = parseInt(v, 10); return isNaN(x) ? null : x; }

function listCalendars(env) {
  if (env.calendar) return env.calendar.listCalendars();
  return content.query(env, CALENDARS_URI, CAL_COLS, null, null,
                       'calendar_displayName ASC')
    .then(function(rows) {
      return rows.map(function(r) {
        var access = n(r[5]);
        return {
          id: n(r[0]),
          name: r[1] || '(unnamed)',
          account: r[2] || '',
          color: n(r[3]),
          tz: r[4] || null,
          writable: access != null && access >= CAL_ACCESS_CONTRIBUTOR,
          visible: r[6] === '1' || r[6] === 1
        };
      });
    });
}

// Events whose instances overlap [start, end). Returns one row per instance
// (recurring events expanded). Sorted by start ascending.
function listEvents(env, opts) {
  if (env.calendar) return env.calendar.listEvents(opts || {});
  opts = opts || {};
  var start = opts.start, end = opts.end;
  if (start == null || end == null) {
    return Promise.reject('calendar.listEvents: need {start, end}');
  }
  var uri = INSTANCES_BASE + '/' + Math.floor(start) + '/' + Math.floor(end);
  return content.query(env, uri, INST_COLS, null, null, 'begin ASC')
    .then(function(rows) {
      var out = [];
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var eid = n(r[0]);
        if (eid == null) continue;
        out.push({
          id: eid,
          eventId: eid,
          calId: n(r[6]),
          title: r[3] || '(no title)',
          start: n(r[1]),
          end: n(r[2]),
          allDay: r[4] === '1' || r[4] === 1,
          location: r[5] || '',
          desc: r[7] || ''
        });
      }
      return out;
    });
}

// Parse 'content://com.android.calendar/events/42' -> 42.
function tailId(uri) {
  if (!uri) return null;
  var m = String(uri).match(/\/(\d+)(?:\?|$)/);
  return m ? parseInt(m[1], 10) : null;
}

// Insert an event. For all-day events CalendarContract requires UTC-midnight
// boundaries and eventTimezone='UTC'; for timed events dtstart/dtend are
// absolute epoch ms and the timezone is the owning calendar's zone.
function addEvent(env, ev) {
  if (env.calendar) return env.calendar.addEvent(ev || {});
  if (!ev || ev.calId == null) {
    return Promise.reject('calendar.addEvent: need calId');
  }
  if (!ev.title) return Promise.reject('calendar.addEvent: need title');
  if (ev.start == null || ev.end == null) {
    return Promise.reject('calendar.addEvent: need start/end');
  }
  var values = {
    calendar_id: ev.calId,
    title: ev.title,
    dtstart: Math.floor(ev.start),
    dtend: Math.floor(ev.end),
    hasAlarm: 0
  };
  if (ev.allDay) {
    values.allDay = 1;
    values.eventTimezone = 'UTC';
  } else {
    values.allDay = 0;
    values.eventTimezone = ev.tz || 'UTC';
  }
  if (ev.location) values.eventLocation = ev.location;
  if (ev.desc) values.description = ev.desc;

  return content.insert(env, EVENTS_URI, values).then(function(uri) {
    var id = tailId(uri);
    if (id == null) return Promise.reject('calendar.addEvent: no id back');
    return id;
  });
}

// Patch an existing event. Only the fields present in `ev` are written
// (calendar_id is intentionally not moved — cross-calendar moves are flaky).
function updateEvent(env, ev) {
  if (env.calendar) return env.calendar.updateEvent(ev || {});
  var id = ev && (ev.id != null ? ev.id : ev.eventId);
  if (id == null) return Promise.reject('calendar.updateEvent: need id');
  var values = {};
  if (ev.title != null) values.title = ev.title;
  if (ev.start != null) values.dtstart = Math.floor(ev.start);
  if (ev.end != null) values.dtend = Math.floor(ev.end);
  if (ev.allDay != null) {
    values.allDay = ev.allDay ? 1 : 0;
    values.eventTimezone = ev.allDay ? 'UTC' : (ev.tz || 'UTC');
  } else if (ev.tz != null) {
    values.eventTimezone = ev.tz;
  }
  if (ev.location != null) values.eventLocation = ev.location;
  if (ev.desc != null) values.description = ev.desc;
  return content.update(env, EVENTS_URI, values, '_id = ?', [String(id)]);
}

function removeEvent(env, arg) {
  if (env.calendar) return env.calendar.removeEvent(arg);
  var id = (typeof arg === 'number') ? arg
         : (arg && arg.eventId != null) ? arg.eventId
         : (arg && arg.id != null) ? arg.id : null;
  if (id == null) return Promise.reject('calendar.removeEvent: need eventId');
  return content.delete(env, EVENTS_URI, '_id = ?', [String(id)]);
}

// Live ContentObserver on the events table. onChange() fires (and the native
// pump flags a render) whenever any event changes — incl. Google sync writes.
// Returns a handle (number) or -1 if the native bridge lacks observe support;
// pass the handle to unobserve() on teardown. Observing the events URI also
// catches inserts/deletes under it.
function observeEvents(env, onChange) {
  if (env.calendar) return -1; // Native store revisions are consumed by the widget.
  return content.observe(env, EVENTS_URI, onChange);
}
function unobserve(env, handle) {
  if (env.calendar) return;
  return content.unobserve(env, handle);
}

module.exports = {
  available: available,
  storeManaged: storeManaged,
  revision: revision,
  deviceTimezone: deviceTimezone,
  checkAccess: checkAccess,
  requestAccess: requestAccess,
  listCalendars: listCalendars,
  observeEvents: observeEvents,
  unobserve: unobserve,
  updateEvent: updateEvent,
  listEvents: listEvents,
  addEvent: addEvent,
  removeEvent: removeEvent
};
