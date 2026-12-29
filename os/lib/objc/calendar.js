// objc/calendar.js -- env.calendar over env.objc: a JS port of
// hosts/ios/CalendarProvider.m (+ its NativeServices.m glue), same API and
// results, so providers/calendar could use it in place of env.calendar.
//
//   var CA = require('objc/calendar').get(env)   null without env.objc
//   CA.listCalendars()        Promise<[{id, name, account, color, tz, writable, visible}]>
//   CA.listEvents({start, end})  Promise<[{id, eventId, calId, title, start, end,
//                              allDay, location, desc, tz}]>   epoch ms, sorted
//   CA.addEvent({calId, title, start, end, allDay, tz, location, desc})  Promise<eventId>
//   CA.updateEvent({id, ...changed fields})   Promise<1>
//   CA.removeEvent(id | {id})                 Promise<1>
//   CA.revision()             bumps on EKEventStoreChangedNotification
//   CA.timezone()             the device's IANA zone
//   Failures reject with a string, like the native provider.
//
// Every request first asks for access (requestFullAccessToEventsWithCompletion:
// on iOS 17+, else requestAccessToEntityType:completion:; vB@ blocks), then
// runs on the JS thread. Event columns come back in one valueForKeyPath:
// call each; NSDate columns convert to epoch ms through toJS().

var Objc = require('_objc');
var C = require('./_common.js');

var ENTITY_EVENT = 0;                   // EKEntityTypeEvent
var SPAN_FUTURE = 1;                    // EKSpanFutureEvents
var DAY = 86400000, YEAR = 365 * DAY;
var MIN_MS = -62135596800000, MAX_MS = 253402300799000;
var DENIED = 'Calendar permission denied', FAILED = 'Calendar operation failed';

function calDate(v) { return typeof v === 'number' && isFinite(v) && v >= MIN_MS && v <= MAX_MS ? v : null; }
// Shared all-day dates are UTC midnights; EventKit uses floating local dates.
function toUTCDay(ms) { var d = new Date(ms); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); }
function toLocalDay(ms) { var d = new Date(ms); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime(); }
// CalendarProvider.m: 0xff000000 | (uint32_t)(red*255) << 16 | ..., from
// -[UIColor getRed:green:blue:alpha:] (extended sRGB, which env.objc.color
// reports too); no color or no RGB answer leaves the components at 0.
function argb(c) {
  function u(v) { v = Math.trunc((c ? v : 0) * 255); return v > 0 ? v : 0; }
  return (0xff000000 | (u(c && c.r) << 16) | (u(c && c.g) << 8) | u(c && c.b)) >>> 0;
}

function create(env) {
  if (!Objc.available(env)) return null;
  var O = env.objc;
  var Store = O.cls('EKEventStore');
  if (!Store) return null;
  var store = Store.call('new');
  var NSDate = O.cls('NSDate'), NSTimeZone = O.cls('NSTimeZone');
  var revision = 0;
  C.observe(env, '_objcCalendarObs', Objc.constant(env, 'EKEventStoreChangedNotification', 'EKEventStoreChangedNotification'),
            store, function () { revision++; });

  function fail(msg) { throw new Error(msg); }
  function date(ms) { return NSDate.call('dateWithTimeIntervalSince1970:', ms / 1000); }
  function ms(d) { return d ? d.call('timeIntervalSince1970') * 1000 : null; }
  function localName() { return NSTimeZone.call('localTimeZone').call('name'); }
  function column(arr, path) { return arr.call('valueForKeyPath:', path).toJS(); }

  function listCalendars() {
    var cals = store.call('calendarsForEntityType:', ENTITY_EVENT);
    var ids = column(cals, 'calendarIdentifier'), titles = column(cals, 'title');
    var accounts = column(cals, 'source.title'), writable = column(cals, 'allowsContentModifications');
    var tz = localName();
    return ids.map(function (id, i) {
      // CGColor is a CGColorRef: a CF handle (bridges without color() give black).
      var cg = O.color ? cals.call('objectAtIndex:', i).call('CGColor') : null;
      return { id: id, name: titles[i] || '(unnamed)', account: accounts[i] || '', color: argb(cg ? O.color(cg) : null),
               tz: tz, writable: !!writable[i], visible: true };
    });
  }

  function listEvents(fields) {
    var start = calDate(fields.start), end = calDate(fields.end);
    if (start === null || end === null || !(end > start)) fail('Calendar range needs start < end');
    var rows = [], seen = {}, local = localName();
    // EventKit truncates predicates wider than four years: query a year at a
    // time and drop the events that span a boundary twice.
    for (var cursor = start; cursor < end;) {
      var next = Math.min(cursor + YEAR, end);
      var events = store.call('eventsMatchingPredicate:', store.call('predicateForEventsWithStartDate:endDate:calendars:',
        date(cursor - DAY), date(next + DAY), null));
      var ids = column(events, 'eventIdentifier'), cal = column(events, 'calendar.calendarIdentifier');
      var titles = column(events, 'title'), starts = column(events, 'startDate'), ends = column(events, 'endDate');
      var allDay = column(events, 'allDay'), where = column(events, 'location'), notes = column(events, 'notes');
      var zones = column(events, 'timeZone.name');
      for (var i = 0; i < ids.length; i++) {
        if (!ids[i] || starts[i] == null || ends[i] == null) continue;
        var s = allDay[i] ? toUTCDay(starts[i]) : starts[i], e = allDay[i] ? toUTCDay(ends[i]) : ends[i];
        if (s >= end || e <= start) continue;
        var key = ids[i] + ':' + (s / 1000).toFixed(6);
        if (seen[key]) continue;
        seen[key] = true;
        rows.push({ id: ids[i], eventId: ids[i], calId: cal[i], title: titles[i] || '(no title)', start: s, end: e,
                    allDay: !!allDay[i], location: where[i] || '', desc: notes[i] || '',
                    tz: allDay[i] ? 'UTC' : (zones[i] || local) });
      }
      cursor = next;
    }
    return rows.sort(function (a, b) { return a.start - b.start; });
  }

  // addEvent / updateEvent / removeEvent: CalendarProvider perform:, line by line.
  function write(method, arg) {
    var fields = arg && typeof arg === 'object' ? arg : {};
    var adding = method === 'addEvent';
    var id = C.text(typeof arg === 'string' ? arg : (C.has(fields, 'id') ? fields.id : fields.eventId));
    if (!adding && !id) fail('Calendar event identifier required');
    var event = adding ? O.cls('EKEvent').call('eventWithEventStore:', store) : store.call('eventWithIdentifier:', id);
    if (!event) fail('Calendar event not found');
    if (adding) {
      event.call('setCalendar:', store.call('calendarWithIdentifier:', C.text(fields.calId)));
      if (!event.call('calendar')) fail('Calendar not found');
    }
    if (!event.call('calendar').call('allowsContentModifications')) fail('Calendar is read-only');
    var err = [];
    if (method === 'removeEvent') {
      if (!store.call('removeEvent:span:commit:error:', event, SPAN_FUTURE, true, err)) fail(Objc.errorText(err[0]) || FAILED);
      return 1;
    }
    var wasAllDay = event.call('isAllDay');
    function current(sel) { var v = ms(event.call(sel)); return v !== null && wasAllDay ? toUTCDay(v) : v; }
    var start = C.has(fields, 'start') ? calDate(fields.start) : current('startDate');
    var end = C.has(fields, 'end') ? calDate(fields.end) : current('endDate');
    var title = C.has(fields, 'title') ? C.text(fields.title) : (event.call('title') || '');
    if (start === null || end === null || !(end > start) || !title) fail('Calendar event needs title and start < end');
    var zone = C.has(fields, 'tz') ? NSTimeZone.call('timeZoneWithName:', C.text(fields.tz)) : event.call('timeZone');
    if (C.has(fields, 'tz') && !zone) fail('Unknown calendar time zone');
    var allDay = C.has(fields, 'allDay') ? (typeof fields.allDay === 'number' || typeof fields.allDay === 'boolean') && !!fields.allDay
                                         : wasAllDay;
    event.call('setTitle:', title);
    // Setting a time zone after allDay can turn the event back into a timed one.
    event.call('setTimeZone:', allDay ? null : (zone || NSTimeZone.call('localTimeZone')));
    event.call('setAllDay:', allDay);
    event.call('setStartDate:', date(allDay ? toLocalDay(start) : start));
    event.call('setEndDate:', date(allDay ? toLocalDay(end) : end));
    if (C.has(fields, 'location')) event.call('setLocation:', C.text(fields.location));
    if (C.has(fields, 'desc')) event.call('setNotes:', C.text(fields.desc));
    var saved = store.call('saveEvent:span:commit:error:', event, SPAN_FUTURE, true, err);
    if (!saved && err[0]) fail(Objc.errorText(err[0]) || FAILED);   // NO without an error: nothing changed
    if (adding && !event.call('eventIdentifier')) fail('Calendar did not return an event identifier');
    return adding ? event.call('eventIdentifier') : 1;
  }

  function request(fn) {
    var full = store.responds('requestFullAccessToEventsWithCompletion:');
    return C.access(env, store, full ? 'requestFullAccessToEventsWithCompletion:' : 'requestAccessToEntityType:completion:',
                    full ? [] : [ENTITY_EVENT], DENIED, fn);
  }

  return {
    listCalendars: function () { return request(listCalendars); },
    listEvents: function (f) { return request(function () { return listEvents(f && typeof f === 'object' ? f : {}); }); },
    addEvent: function (f) { return request(function () { return write('addEvent', f); }); },
    updateEvent: function (f) { return request(function () { return write('updateEvent', f); }); },
    removeEvent: function (a) { return request(function () { return write('removeEvent', a); }); },
    revision: function () { return revision; },
    timezone: localName
  };
}

var inst = null;
function get(env) { return inst || (inst = create(env)); }

module.exports = { available: Objc.available, create: create, get: get };
