/** What `exportDataset` said to the recorded run in each state. */

export const QUESTION = 'I got my desk lamp last week. Can I send it back?';
export const ANSWER =
  'I am sorry, but you can no longer return your desk lamp. It was delivered more than 30 days ago.';
export const CORRECTED =
  'The lamp I found was delivered on 8 November 2025, so its 30 days are over. You say last week: do you mean another order?';

export const REFUSED = 'Dataset export refused 1 ineligible model call(s): pii_not_approved';

export const MESSAGES = [
  {
    role: 'system',
    content:
      'You help customers of a furniture shop. Order: {"id":"A-2207","item":"Desk lamp","delivered":"2025-11-08"} Policy: {"days_since_delivery":415,"limit":30,"allowed":false}',
  },
  { role: 'user', content: QUESTION },
  { role: 'assistant', content: CORRECTED },
];
export const SHA256 = '8124485f628c3b2e';
