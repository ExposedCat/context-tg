export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function escapeHtmlAttribute(text: string): string {
  return escapeHtml(text).replaceAll('"', "&quot;");
}

export function escapeXml(text: string): string {
  return escapeHtml(text);
}

export function escapeXmlAttribute(text: string): string {
  return escapeHtmlAttribute(text);
}

export function normalizeWhitespace(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

export function truncateCodePoints(text: string, length: number): string {
  return Array.from(text).slice(0, length).join("");
}
