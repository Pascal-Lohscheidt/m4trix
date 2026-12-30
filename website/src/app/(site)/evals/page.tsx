import type { Metadata } from 'next';
import Link from 'next/link';
import { Code } from '@/components/site/Code';
import { CopyButton } from '@/components/site/CopyButton';
import { answerTo, passes, QUESTIONS, REPETITIONS } from './answers';
import { average, PULL_REQUEST } from './average';
import './evals.css';
import { Main } from './Main';

export const metadata: Metadata = {
  title: { absolute: 'm4trix Evals: one wrong answer fails the build' },
  description:
    'Ask your agent each question many times. One bad answer ends the command with exit code 1. A test suite in TypeScript for m4trix, LangGraph or any API.',
  alternates: { canonical: '/evals' },
};

export default function EvalsPage() {
  return (
    <Main>
      <header className="top with-wall">
        <h1>
          One wrong answer
          <br />
          <span className="in">fails the build.</span>
        </h1>
        <div className="say">
          <p className="lead">
            Ask each question many times. With <code>--ci</code>, one bad answer ends the command
            with exit code 1.
          </p>
          <div className="btns">
            <Link className="btn" href="/docs/evals/quick-start">
              Write your first test
            </Link>
            <CopyButton command="npm install -D @m4trix/evals" />
          </div>
          <button type="button" className="line" aria-pressed="false">
            <small>Add this line to the prompt</small>
            <span>Answer in one sentence.</span>
            <i />
          </button>
          <p className="score" aria-live="polite">
            <b>476</b>
            <span>
              of 480 answers are right.
              <br />
              <em />
            </span>
          </p>
          <div className="ans" aria-live="polite" />
          <button type="button" className="nextFail">
            Show the next wrong answer
          </button>
        </div>
        <figure className="board">
          <figcaption>
            24 questions, 20 answers each. Click one to read it. A script plays the model.
          </figcaption>
          <Wall />
        </figure>
        <div className="heap" aria-hidden></div>
      </header>

      <section className="sec strict">
        <div className="head">
          <h2>
            The average
            <br />
            <span className="in">looked fine.</span>
          </h2>
          <p className="lead">
            In one recorded run, three of six questions with a wrong answer would pass a 70-point
            average. With Evals, none of them pass.
          </p>
        </div>
        <div className="limit rise">
          <label htmlFor="eval-threshold">
            Pass when the average is at least <b>70</b>
          </label>
          <input id="eval-threshold" type="range" min="50" max="100" step="5" defaultValue="70" />
        </div>
        <div className="questions">
          {PULL_REQUEST.map(({ question, scores }) => (
            <div key={question} className="one">
              <p>{question}</p>
              <Scores scores={scores} />
              <p className="avg">
                <b>{average(scores)}</b>
                <span />
              </p>
            </div>
          ))}
        </div>
        <p className="verdict">
          <b>3</b>
          <span>
            of 6 questions with wrong answers
            <br />
            would pass. With Evals, none.
          </span>
        </p>
        <p className="fine">
          ½ means that one of the two words was missing. Recorded with{' '}
          <span className="mono">--ci</span>. A script plays the model. The price of this rule: a
          question that fails now and then blocks the merge, so keep the set for pull requests small
          and strict, and run the big one at night.
        </p>
      </section>

      <section className="sec repo">
        <div className="head">
          <h2>
            A test suite
            <br />
            <span className="in">in four files.</span>
          </h2>
          <p className="lead">
            Questions, a dataset, a scorer and a run config, each a TypeScript file the command
            finds by its name.
          </p>
        </div>
        <div className="tree panel rise">
          <fieldset className="files" aria-label="Files">
            <p>evals/</p>
            <button type="button" className="now">
              shop.test-case.ts
            </button>
            <button type="button">shop.dataset.ts</button>
            <button type="button">says.evaluator.ts</button>
            <button type="button">shop.run-config.ts</button>
            <p>.eval-results/</p>
            <button type="button">dataset-shop_run-….jsonl</button>
          </fieldset>
          <div className="show">
            <Code>{`
export const signedCopy = TestCase.describe({
  name: 'signed-copy',
  tags: ['shop'],
  inputSchema: S.Struct({ question: S.String }),
  input: { question: 'Can I return a signed copy?' },
  outputSchema: S.Struct({ says: S.Array(S.String) }),
  output: { says: ['30 days', 'unread'] },
});
`}</Code>
            <p className="note">
              One question, and the words that a good answer has to contain. TypeScript checks both
              against their schema.
            </p>
            <Code hidden>{`
export const shop = Dataset.define({
  name: 'shop',
  displayName: 'Book shop',
  includedTags: ['shop'],
});
`}</Code>
            <p className="note" hidden>
              All cases with this tag. A new case joins when it has the tag.
            </p>
            <Code hidden>{`
.evaluate(async ({ input, output }) => {
  const answer = await askSupport(input.question);
  const must = output?.says ?? [];
  const said = must.filter((words) => answer.includes(words));
  const value = (100 * said.length) / must.length;

  return {
    scores: [
      percentScore.make(
        { value },
        { definePassed: (score) => score.value === 100 },
      ),
    ],
  };
})
`}</Code>
            <p className="note" hidden>
              Scoring is a function. Compare words or numbers, or call a model.
            </p>
            <Code hidden>{`
export const pullRequest = RunConfig.define({
  name: 'pull-request',
  runs: [{
    dataset: shop,
    evaluators: [says],
    repetitions: 5,
  }],
});
`}</Code>
            <p className="note" hidden>
              What a pull request runs: this dataset, five times each.
            </p>
            <Code hidden lang="json">{`
{
  "type": "TestCaseProgress",
  "testCaseName": "Greets and offers help",
  "repetitionIndex": 1,
  "passed": true,
  "durationMs": 647,
  "evaluatorScores": [ … ]
}
`}</Code>
            <p className="note" hidden>
              One line for each answer. Search it with jq, keep it as a CI artifact, delete it when
              you like.
            </p>
          </div>
        </div>
      </section>

      <section className="sec any split">
        <div className="head">
          <h2>
            It tests
            <br />
            <span className="in">LangGraph too.</span>
          </h2>
          <p className="lead">
            Evals calls a function. Inside it can be m4trix, LangGraph or an HTTP API.
          </p>
        </div>
        <div>
          <fieldset className="tabs" aria-label="What to test">
            <button type="button" className="now">
              LangGraph
            </button>
            <button type="button">m4trix</button>
            <button type="button">Any API</button>
          </fieldset>
          <div className="panel src tilted">
            <Code>{`
export async function askSupport(question: string) {
  const { reply } = await graph.invoke({ question });
  return reply;
}
`}</Code>
            <Code hidden>{`
export async function askSupport(question: string) {
  const { text } = await app.run(UserMessage.make({ text: question }), { until: AssistantMessage });
  return text;
}
`}</Code>
            <Code hidden>{`
export async function askSupport(question: string) {
  const res = await fetch(\`\${url}/support\`, { method: 'POST', body: JSON.stringify({ question }) });
  return (await res.json()).reply;
}
`}</Code>
          </div>
        </div>
      </section>

      <section className="sec">
        <div className="qa">
          <h2>Questions</h2>
          <div>
            <details>
              <summary>Why not Vitest or Jest?</summary>
              <p>
                They work for a few questions, and if that is all you have, stay with them. Evals
                adds what you would write yourself after that: asking each question several times,
                scores next to pass and fail, picking a part of the set by tag or by sample, and a
                result file for each run.
              </p>
            </details>
            <details>
              <summary>How is it different from promptfoo?</summary>
              <p>
                Both run on your machine, and both can fail a build. promptfoo is much bigger. It is
                made for comparing prompts and models from a config file, and it comes with checks
                and judges. Evals has none of that. You write test cases and scoring in TypeScript,
                with types, and call your own function.
              </p>
            </details>
            <details>
              <summary>Can I use another model as a judge?</summary>
              <p>
                Yes. An evaluator is an async function, so call the model in it and return a score.
                There is no ready-made judge and no prompt for one.
              </p>
            </details>
            <details>
              <summary>Can it compare a run with the last one?</summary>
              <p>
                Not by itself. A run reports what passes and fails in that run. The results are JSON
                Lines files, so you can keep two of them and compare. The wall at the top of this
                page does that, with 480 answers for each prompt.
              </p>
            </details>
            <details>
              <summary>How many times should I ask each question?</summary>
              <p>
                Often enough to catch the rarest wrong answer you care about. If a question goes
                wrong in half of the answers, 5 repetitions miss it about 3 times in 100 runs. If it
                goes wrong in 1 of 20 answers, you need about 60 repetitions to catch it 95 times in
                100.
              </p>
            </details>
            <details>
              <summary>What does a run cost?</summary>
              <p>
                The library is free, and your agent calls your model as usual. So 24 questions asked
                five times are 120 paid answers. Four run at the same time by default, and{' '}
                <span className="mono">--concurrency</span> changes that.
              </p>
            </details>
            <details>
              <summary>Are the answers on this page real?</summary>
              <p>
                The scores are real. We recorded them with the real command, 480 answers for each
                prompt and 120 for the pull request. The answers come from a script that plays the
                model, and the shop is made up, so anybody can repeat the run without an API key.
              </p>
            </details>
          </div>
        </div>
      </section>

      <section className="end">
        <h2>
          Break your prompt
          <br />
          <span className="in">on purpose.</span>
        </h2>
        <div className="btns">
          <Link className="btn" href="/docs/evals/quick-start">
            Write your first test
          </Link>
          <CopyButton command="npm install -D @m4trix/evals" />
        </div>
        <div className="pile" aria-hidden></div>
      </section>
    </Main>
  );
}

/** 24 questions with 20 answers each. `motion/wall.ts` lets the reader walk through them. */
function Wall() {
  return (
    <section className="wall flat" aria-label="Recorded answers. Use the arrow keys to select one">
      {QUESTIONS.map((item) => (
        <div key={item.question} className="row">
          <p>{item.question}</p>
          <div className="cells">
            {REPETITIONS.map((i) => (
              <button
                key={i}
                type="button"
                className={passes(item, answerTo(item, i)) ? 'c' : 'c bad'}
                tabIndex={-1}
              />
            ))}
          </div>
          <em />
        </div>
      ))}
    </section>
  );
}

function Scores({ scores }: { scores: number[] }) {
  return (
    <div>
      {scores.map((score, i) => {
        const key = `${i} ${score}`;
        if (score === 100) return <i key={key} />;
        if (score) {
          return (
            <i key={key} className="half">
              ½
            </i>
          );
        }
        return (
          <i key={key} className="bad">
            <b className="tick x" />
          </i>
        );
      })}
    </div>
  );
}
