import { type ChatModel, completeModel, type ModelMessage } from '@m4trix/core';

declare const model: ChatModel;

export async function example(): Promise<void> {
  // #region conversation
  const messages: ModelMessage[] = [{ role: 'user', content: 'Name a river in Spain.' }];

  const { message } = await completeModel(model, { messages });
  messages.push(message, { role: 'user', content: 'How long is it?' });

  const { text } = await completeModel(model, { messages });
  // #endregion conversation
  console.log(text);
}
