const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Remove the final visible character without leaving part of a composed grapheme behind. */
export function removeLastGrapheme(text: string): string {
  let lastStart = 0;
  for (const segment of graphemes.segment(text)) lastStart = segment.index;
  return text.slice(0, lastStart);
}
