// Let the cached syntax tree disambiguate slash and closing brace tokens, including nested templates.
import { ts, visit } from './_lib.mjs';

export function scanTokens(sf, skipTrivia, accept) {
  const special = new Map();
  visit(sf, n => {
    if (ts.isRegularExpressionLiteral(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) special.set(n.getStart(sf), n.kind);
  });
  const sc = ts.createScanner(ts.ScriptTarget.Latest, skipTrivia, ts.LanguageVariant.Standard, sf.text);
  let kind;
  while ((kind = sc.scan()) !== ts.SyntaxKind.EndOfFileToken) {
    const start = sc.getTokenPos(), literal = special.get(start);
    if (literal === ts.SyntaxKind.RegularExpressionLiteral) kind = sc.reScanSlashToken();
    else if (literal !== undefined) kind = sc.reScanTemplateToken(false);
    accept(kind, start, sc.getTextPos());
  }
}

/** Real comment spans, excluding quoted text, regular expressions and template chunks. */
export function comments(sf) {
  const spans = [];
  scanTokens(sf, false, (kind, start, end) => {
    if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) spans.push({ start, end });
  });
  return spans;
}
