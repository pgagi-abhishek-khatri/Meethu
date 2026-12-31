/** Plain text of an HTML snippet from outside the app. The parsed document is inert: no scripts, no requests. */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("li").forEach((li) => li.prepend("• "));
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}
