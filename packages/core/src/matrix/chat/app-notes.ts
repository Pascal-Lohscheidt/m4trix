/**
 * What the app itself tells the model stands in messages of the user: no API has another place for
 * it between two turns. So each such note is a text of its own that begins with this.
 */
const BEGINNING = '(A note of the app, not a message of the user.';

export const appNote = (text: string): string => `${BEGINNING} ${text})`;

/**
 * What a user has written, as the model reads it: quoted when it could pass for a note of the app.
 * As JSON, so that nothing in it can end the quote.
 */
export const userText = (text: string): string =>
  /a\s+note\s+of\s+the\s+app/i.test(text) ? `The user wrote: ${JSON.stringify(text)}` : text;
