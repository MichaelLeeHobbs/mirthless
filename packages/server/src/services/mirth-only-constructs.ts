// Mirth script constructs GalvaniGraph does not run (D-244), with what to use instead. The import
// keeps code templates as written and lists these so the operator knows what to rewrite. `message` is
// not one of them: it is a common parameter name in a template's function.

const MIRTH_ONLY_CONSTRUCTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:msg|tmp)\s*\[\s*['"]/, "E4X field access (msg['PID']...): use msg.get('PID.5.1') / msg.set, where [n] counts from 1, so Mirth's msg['OBX'][1]['OBX.5'] is msg.get('OBX[2].5')"],
  [/\bfor\s+each\s*\(/, "Rhino 'for each': use for...of"],
  [/\bnew\s+XML\s*\(/, 'E4X new XML(...): build HL7 with parseHL7 and msg.set'],
  // None is JavaScript outside a string: no operand starts with `<`, and `..`, `.@` and `.(` are no operators.
  [/(?:[=(,+?:[]|\breturn)\s*<[A-Za-z>]|[\w)\]]\.(?:\.[A-Za-z@*]|@|\()/, 'E4X literal or query (<a/>, msg..PID, node.@id), which does not compile outside a string: build and read HL7 with parseHL7, msg.get and msg.set'],
  [/\b(?:Packages|java|javax|org\.apache|com\.mirth)\./, 'Java classes: use JavaScript built-ins'],
  [/\b(?:channelMap|connectorMap|responseMap|globalMap|globalChannelMap|sourceMap|configurationMap)\.(?:put|get|containsKey|remove)\s*\(/, 'Java map methods (channelMap.put): use $c(key, value) or channelMap[key]'],
  [/\bconnectorMessage\.get\w+\s*\(/, 'connectorMessage.getRawData(): use rawData'],
  [/\b(?:ResponseFactory|DateUtil|FileUtil|SerializerFactory|ACKGenerator|ChannelUtil|AttachmentUtil|stringUtils|router)\./, 'Mirth user API objects: use the GalvaniGraph scripting API'],
  // Bounded, so that a script of many calls is not read to its end from each.
  [/\bvalidate\s*\([^;]{0,1000}?\bnew\s+Array\s*\(/, "Mirth's validate(value, default, replacements): use value || default, and String.replace for each replacement"],
];

/** `what` begins the warning: `Code template "A" uses`. */
export function mirthOnlyTemplateWarning(what: string, code: string): string | null {
  const found = MIRTH_ONLY_CONSTRUCTS.filter(([pattern]) => pattern.test(code)).map(([, hint]) => hint);
  return found.length === 0 ? null : `${what} Mirth-only constructs that will fail until rewritten: ${found.join('; ')}`;
}
