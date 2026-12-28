import { type ChatModel, complete, type ModelMessage } from '@m4trix/core/matrix';

declare const model: ChatModel;

export async function example(): Promise<void> {
  // #region conversation
  const messages: ModelMessage[] = [{ role: 'user', content: 'Name a river in Spain.' }];

  const { message } = await complete(model, { messages });
  messages.push(message, { role: 'user', content: 'How long is it?' });

  const { text } = await complete(model, { messages });
  // #endregion conversation
  console.log(text);
}
