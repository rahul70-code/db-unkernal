// Your details, shown in the About popup. Everything here is visible to anyone who uses
// the app or reads its source. Rows with an empty value are hidden.
/** Shown as the "source" row; hidden when empty. */
export const REPO = "github.com/rahul70-code/db-unkernal";

export const AUTHOR = {
  name: "Rahul Talreja",
  github: "rahul70-code",
  /** Where the contact form sends mail. The form stays disabled while this is empty. */
  email: "",
};

export const template = (from: string) => ({
  subject: "Hello from db-unkernal",
  body: `Hi ${AUTHOR.name.split(" ")[0]},\n\nI tried db-unkernal and wanted to get in touch about:\n\n\nRegards,\n${from}`,
});

export const mailtoLink = (to: string, subject: string, body: string) =>
  `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replaceAll("\n", "\r\n"))}`;

export const gmailLink = (to: string, subject: string, body: string) =>
  `https://mail.google.com/mail/?${new URLSearchParams({ view: "cm", fs: "1", to, su: subject, body })}`;
