export interface CharsetFlag {
  /** Why a text may not be what was sent: bytes that could not be read are U+FFFD in it. Holds none of the text. */
  readonly charsetError?: string | undefined;
}

/** To spread into a source map, an answer or a result; it adds nothing when every byte could be read (D-483, D-514). */
export function charsetFlag({ charsetError }: CharsetFlag): { readonly charsetError?: string } {
  return charsetError === undefined ? {} : { charsetError };
}
