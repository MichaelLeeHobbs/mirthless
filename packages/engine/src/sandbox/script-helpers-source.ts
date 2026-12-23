/**
 * The sandbox's half of the helpers: text of the bootstrap in sandbox-executor.ts, inside its
 * `__build`, whose functions it uses (`dispatch`, `text`, `look`, `isText`). Whatever a script gives
 * is turned into a string or a number here, before it goes to the host.
 */
export const SCRIPT_HELPERS_SRC = `
  var RealDate = Date;
  var RealBytes = Uint8Array;
  var fromCharCode = String.fromCharCode;
  var plainToString = Object.prototype.toString;
  var hasOwn = Object.prototype.hasOwnProperty;
  var isView = ArrayBuffer.isView;

  // An option that is undefined is mostly a lookup that found nothing, such as the zone of a site.
  function options(call, name, v) {
    if (v === undefined || v === null) { return '{}'; }
    var seen = look(v, name, true);
    if (seen.lost !== null) { throw new TypeError(call + ': ' + seen.lost.at + ' is ' + seen.lost.name + ', which is no value for it'); }
    return isText(seen.out);
  }
  function timeOfDate(call, v) {
    var at;
    try { at = apply(timeOf, v, []); } catch (notADate) { throw new TypeError(call + ' takes a Date, such as Dates.parse gives'); }
    if (!finite(at)) { throw new TypeError(call + ': the Date is not valid'); }
    return at;
  }
  // Often a field the message lacks: a document must not become an empty one without a word.
  function mustBeGiven(call, v) {
    if (v === undefined || v === null) { throw new TypeError(call + ': the data is ' + S(v)); }
  }
  function encoded(call, v) {
    mustBeGiven(call, v);
    if (isList(v)) { throw new TypeError(call + ' takes text, and this is a list'); }
    return text(v);
  }
  // [what the characters are, the characters]
  function dataOf(call, v) {
    mustBeGiven(call, v);
    if (v instanceof RealBytes) {
      var parts = '';
      for (var i = 0; i < v.length; i += 8192) { parts += apply(fromCharCode, null, v.subarray(i, i + 8192)); }
      return ['bytes', parts];
    }
    if (typeof v === 'function' || (typeof v === 'number' && !finite(v)) || (typeof v === 'object' && (isList(v) || isView(v) || v.toString === plainToString))) {
      throw new TypeError(call + ' takes text or a Uint8Array; use JSON.stringify for an object');
    }
    return ['text', S(v)];
  }
  function bytesOf(chars) {
    var bytes = new RealBytes(chars.length);
    for (var i = 0; i < chars.length; i += 1) { bytes[i] = chars.charCodeAt(i); }
    return bytes;
  }

  globalThis.Dates = Object.freeze({
    now: function (pattern, opts) { return dispatch('help.now', pattern == null ? 'yyyyMMddHHmmss' : S(pattern), options('Dates.now', 'options', opts)); },
    parse: function (value, pattern, opts) { return new RealDate(dispatch('help.parse', text(value), text(pattern), options('Dates.parse', 'options', opts))); },
    format: function (date, pattern, opts) { return dispatch('help.format', timeOfDate('Dates.format', date), text(pattern), options('Dates.format', 'options', opts)); },
    convert: function (value, from, to, opts) { return dispatch('help.convert', text(value), text(from), text(to), options('Dates.convert', 'options', opts)); },
    parseHL7: function (value, opts) {
      var read = parse(dispatch('help.parseHL7', text(value), options('Dates.parseHL7', 'options', opts)));
      return { date: new RealDate(read.at), precision: read.precision, offset: read.offset, zone: read.zone };
    },
    formatHL7: function (value, opts) {
      var read = value !== null && typeof value === 'object' && apply(hasOwn, value, ['date']) ? value : null;
      var at = timeOfDate('Dates.formatHL7', read === null ? value : read.date);
      var said = read === null ? undefined : options('Dates.formatHL7', 'timestamp', { precision: read.precision, zone: read.zone, hasOffset: read.offset != null });
      return dispatch('help.formatHL7', at, said, options('Dates.formatHL7', 'options', opts));
    },
    add: function (date, amounts, opts) {
      if (amounts === undefined || amounts === null) { throw new TypeError('Dates.add takes what to add, such as { days: 1 }'); }
      return new RealDate(dispatch('help.add', timeOfDate('Dates.add', date), options('Dates.add', 'amounts', amounts), options('Dates.add', 'options', opts)));
    },
    age: function (birth, opts) {
      var given = opts == null ? {} : opts;
      if (apply(plainToString, given, []) !== '[object Object]') { throw new TypeError('Dates.age: the options are an object with at, zone'); }
      for (var name in given) { if (name !== 'at' && name !== 'zone') { throw new TypeError('Dates.age: there is no option ' + name + '; it has at, zone'); } }
      if ('zone' in given && typeof given.zone !== 'string') { throw new TypeError('Dates.age: the option zone is not text'); }
      return parse(dispatch('help.age', text(birth), 'at' in given ? timeOfDate('Dates.age', given.at) : undefined, given.zone));
    }
  });
  globalThis.Base64 = Object.freeze({
    encode: function (data) { var d = dataOf('Base64.encode', data); return dispatch('help.base64', d[0], d[1]); },
    decode: function (value, opts) { return dispatch('help.unbase64', encoded('Base64.decode', value), options('Base64.decode', 'options', opts)); },
    decodeBytes: function (value) { return bytesOf(dispatch('help.base64Bytes', encoded('Base64.decodeBytes', value))); }
  });
  globalThis.Hex = Object.freeze({
    encode: function (data) { var d = dataOf('Hex.encode', data); return dispatch('help.hex', d[0], d[1]); },
    decode: function (value, opts) { return dispatch('help.unhex', encoded('Hex.decode', value), options('Hex.decode', 'options', opts)); },
    decodeBytes: function (value) { return bytesOf(dispatch('help.hexBytes', encoded('Hex.decodeBytes', value))); }
  });
  globalThis.Hash = Object.freeze({
    sha256: function (data, encoding) { var d = dataOf('Hash.sha256', data); return dispatch('help.sha256', d[0], d[1], encoding == null ? undefined : S(encoding)); },
    hmacSha256: function (key, data, encoding) {
      var k = dataOf('Hash.hmacSha256', key);
      var d = dataOf('Hash.hmacSha256', data);
      return dispatch('help.hmacSha256', k[0], k[1], d[0], d[1], encoding == null ? undefined : S(encoding));
    }
  });
  globalThis.newUUID = function () { return dispatch('help.uuid'); };
  globalThis.notConverted = function (mirth, why) { throw new Error('The import did not convert this piece of the Mirth script: ' + S(mirth) + ' (' + S(why) + ')'); };

  function idOf(v) { return v !== null && typeof v === 'object' && typeof v.__segment === 'number' ? v.__segment : undefined; }
  function makeSegment(id, name) {
    return {
      __segment: id,
      name: name,
      get: function (p) { return dispatch('seg.get', id, text(p)); },
      find: function (p) { return dispatch('seg.find', id, text(p)); },
      getRaw: function (p) { return dispatch('seg.getRaw', id, text(p)); },
      getText: function (p) { return dispatch('seg.getText', id, text(p)); },
      isNull: function (p) { return dispatch('seg.isNull', id, text(p)); },
      setNull: function (p) { dispatch('seg.setNull', id, text(p)); },
      set: function (p, v) { dispatch('seg.set', id, text(p), text(v)); },
      setText: function (p, v) { dispatch('seg.setText', id, text(p), text(v)); },
      delete: function (p) { dispatch('seg.delete', id, text(p)); },
      repetitions: function (p) { return makeRepetitions(id, text(p), dispatch('seg.repetitions', id, text(p))); },
      remove: function () { dispatch('seg.remove', id); },
      toString: function () { return dispatch('seg.toString', id); },
      toJSON: function () { return dispatch('seg.toString', id); }
    };
  }
  function makeRepetitions(id, field, count) {
    var list = [];
    for (var i = 1; i <= count; i += 1) { list.push(makeRepetition(id, field, i)); }
    return list;
  }
  // Its paths are those of the segment: PID.3.5, which is PID.3[2].5 in the second repetition.
  function makeRepetition(id, field, number) {
    function at(p) {
      var path = text(p);
      if (path !== field && path.slice(0, field.length + 1) !== field + '.') { throw new TypeError('The path ' + path + ' is not one of ' + field); }
      return field + '[' + number + ']' + path.slice(field.length);
    }
    var whole = function () { return text(dispatch('seg.getRaw', id, at(field))); };
    return {
      get: function (p) { return dispatch('seg.get', id, at(p)); },
      find: function (p) { return dispatch('seg.find', id, at(p)); },
      getRaw: function (p) { return dispatch('seg.getRaw', id, at(p)); },
      getText: function (p) { return dispatch('seg.getText', id, at(p)); },
      isNull: function (p) { return dispatch('seg.isNull', id, at(p)); },
      setNull: function (p) { dispatch('seg.setNull', id, at(p)); },
      set: function (p, v) { dispatch('seg.set', id, at(p), text(v)); },
      setText: function (p, v) { dispatch('seg.setText', id, at(p), text(v)); },
      toString: whole,
      toJSON: whole
    };
  }
  function segmentsIn(json) { return parse(json).map(function (s) { return makeSegment(s[0], s[1]); }); }
  function makeGroups(segments, start, opts) {
    var ids = stringify(segments.map(function (s) { return s.__segment; }));
    var byId = {};
    segments.forEach(function (s) { byId[s.__segment] = s; });
    return parse(dispatch('seg.groups', ids, text(start), options('groups', 'options', opts))).map(function (group) {
      return makeGroup(group.map(function (id) { return byId[id]; }));
    });
  }
  function makeGroup(segments) {
    var whole = function () { return segments.map(function (s) { return s.toString(); }).join('\\r'); };
    return {
      first: segments[0],
      segments: function (name) {
        if (arguments.length === 0) { return segments.slice(); }
        if (!/^[A-Z][A-Z0-9]{2}$/.test(text(name))) { throw new TypeError('"' + text(name).slice(0, 20) + '" is not the name of a segment'); }
        return segments.filter(function (s) { return s.name === name; });
      },
      groups: function (start, opts) { return makeGroups(segments, start, opts); },
      toString: whole,
      toJSON: whole
    };
  }
  function insertSegment(handle, what, place) {
    var side; var anchor;
    if (place !== undefined) {
      var sides = place === null || typeof place !== 'object' ? [] : Object.keys(place);
      side = sides[0];
      if (sides.length !== 1 || (side !== 'before' && side !== 'after')) { throw new TypeError('insertSegment: the place is { before: segment } or { after: segment }'); }
      anchor = idOf(place[side]);
      if (anchor === undefined) { throw new TypeError('insertSegment: ' + side + ' is not a segment, such as msg.segments("OBX")[0]'); }
    }
    var copied = idOf(what);
    var id = dispatch('hl7.insert', handle, copied === undefined ? text(what) : undefined, copied, side, anchor);
    return makeSegment(id, dispatch('seg.toString', id).slice(0, 3));
  }
  function addSegmentMethods(message, handle) {
    message.segments = function (name) { return segmentsIn(dispatch('hl7.segments', handle, arguments.length === 0 ? undefined : text(name))); };
    message.groups = function (start, opts) { return makeGroups(segmentsIn(dispatch('hl7.segments', handle, undefined)), start, opts); };
    message.repetitions = function (p) {
      var found = dispatch('hl7.repetitions', handle, text(p));
      if (found === '') { return []; }
      var at = parse(found);
      return makeRepetitions(at[0], at[1], at[2]);
    };
    message.insertSegment = function (what, place) { return insertSegment(handle, what, place); };
    return message;
  }
`;
