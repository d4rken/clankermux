# Model refusals

When the model stops a reply on a refusal (Anthropic's `stop_reason`
`refusal`, OpenAI's content filter), every wire says so in its own terms.
Text the model wrote before the refusal stays in the reply.

## Responses (`/wire/openai/v1/responses`)

The reply's last output item is an assistant message holding a `refusal`
content part:

```json
{
  "status": "completed",
  "metadata": { "refusal_category": "cyber" },
  "output": [
    { "type": "message", "content": [{ "type": "output_text", "text": "Sure, first" }] },
    { "type": "message", "role": "assistant", "status": "completed",
      "content": [{ "type": "refusal", "refusal": "The model refused to answer (category cyber)" }] }
  ]
}
```

The status stays `completed`, without `incomplete_details`: Codex CLI resends
a turn that ends `incomplete` for `content_filter`, and the resend meets the
same refusal. Look for the `refusal` part instead.
`metadata.refusal_category` is present only when the upstream named a
category. The refusal text is the upstream's explanation when it gave one.

When streaming, that message arrives as its own events before the terminal
one: `response.output_item.added`, `response.content_part.added` (part type
`refusal`), `response.refusal.delta`, `response.refusal.done`,
`response.content_part.done`, `response.output_item.done`, and then
`response.completed` with the response above.

A request a Codex account serves natively gets OpenAI's own response, passed
through unchanged.

## Chat Completions (`/wire/openai/v1/chat/completions`)

`finish_reason` is `content_filter` and `message.refusal` carries the refusal
text. When streaming, a chunk with `delta.refusal` comes right before the
chunk with the finish reason. Chat Completions has no field for the category.
Unless the upstream gave an explanation, it appears in the text, as in
`The model refused to answer (category cyber)`.

## Replaying a refused turn

Send the assistant message back as you received it. Both wires accept the
refusal in the history and drop it before the request goes upstream, because
it is not text the model wrote. An assistant message that holds nothing but a
refusal is left out.

## Messages (`/wire/anthropic/v1/messages`)

The reply keeps `stop_reason` `refusal`. Replies served through Claude Code
(see [Claude accounts from other clients](claude-accounts.md)) carry
`stop_details` with `type` `refusal` and whichever of `category` and
`explanation` the upstream named.
