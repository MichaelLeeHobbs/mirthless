/** `1.2.3.dcm` for the stored file `1.2.3_<16 hex digits>.dcm`, so a test can say which image it is. Any other name as it is. */
export function imageName(fileName: string): string {
  return fileName.replace(/_[0-9a-f]{16}\.dcm$/, '.dcm');
}
