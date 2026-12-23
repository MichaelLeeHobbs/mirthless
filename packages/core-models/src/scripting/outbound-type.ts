/** The data type a transformer sends, or null when it has no outbound template and sends the message in the type it came in (D-521). A blank template is none, as in Mirth. */
export function builtDataType(transformer: { readonly outboundTemplate: string | null; readonly outboundDataType: string } | undefined): string | null {
  return (transformer?.outboundTemplate ?? '').trim() === '' ? null : transformer!.outboundDataType;
}
