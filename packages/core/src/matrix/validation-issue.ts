import { type Schema as S, SchemaIssue } from 'effect';

/**
 * One thing that is wrong with a value: `message` says what was expected, `path` where, such as
 * `user.id` or `tags[1]` (`''` is the value itself). What was found is not quoted, unless a filter
 * of your own does it: issues reach models and HTTP clients, and the value may be a secret.
 */
export type ValidationIssue = { readonly path: string; readonly message: string };

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** @internal The issues of a value that does not match its schema. */
export function toValidationIssues(error: S.SchemaError): ReadonlyArray<ValidationIssue> {
  return formatIssues(error.issue).issues.map(({ path = [], message }) => ({
    path: formatPath(path as ReadonlyArray<PropertyKey>),
    message,
  }));
}

function formatPath(path: ReadonlyArray<PropertyKey>): string {
  let out = '';
  for (const key of path) {
    if (typeof key === 'number') out += `[${key}]`;
    else out += out === '' ? String(key) : `.${String(key)}`;
  }
  return out;
}

/** @internal Issues as a list in the message of an error. */
export const formatIssueList = (issues: ReadonlyArray<ValidationIssue>): string =>
  issues
    .map((issue) => `- ${issue.path === '' ? '(root)' : issue.path}: ${issue.message}`)
    .join('\n');
