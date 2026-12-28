//! OpenAI `/v1/chat/completions` compatibility adapter translating requests/responses
//! onto `kin-macmini`'s existing `execute_turn` two-phase scheduler pipeline.

use crate::forwarder::{StreamOut, TurnRequest, execute_turn};
use axum::Json;
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures_util::stream::Stream;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::sync::Arc;
use tokio::sync::mpsc;
use uuid::Uuid;

pub fn openai_to_anthropic_messages(body: &Value) -> (Option<String>, Vec<Value>, String) {
    let mut system_parts: Vec<String> = Vec::new();
    let mut out_msgs: Vec<Value> = Vec::new();
    let mut last_user_text = String::new();

    if let Some(arr) = body.get("messages").and_then(Value::as_array) {
        for m in arr {
            let role = m.get("role").and_then(Value::as_str).unwrap_or("user");
            match role {
                "system" | "developer" => {
                    if let Some(s) = m.get("content").and_then(Value::as_str) {
                        if !s.is_empty() {
                            system_parts.push(s.to_owned());
                        }
                    } else if let Some(blocks) = m.get("content").and_then(Value::as_array) {
                        for b in blocks {
                            if let Some(t) = b.get("text").and_then(Value::as_str) {
                                system_parts.push(t.to_owned());
                            }
                        }
                    }
                }
                "tool" => {
                    let tool_call_id = m.get("tool_call_id").and_then(Value::as_str).unwrap_or("");
                    let content = m.get("content").and_then(Value::as_str).unwrap_or("");
                    let block = json!({
                        "type": "tool_result",
                        "tool_use_id": tool_call_id,
                        "content": content,
                    });
                    if let Some(last) = out_msgs.last_mut()
                        && last.get("role").and_then(Value::as_str) == Some("user")
                        && last.get("content").and_then(Value::as_array).is_some()
                    {
                        last["content"].as_array_mut().unwrap().push(block);
                    } else {
                        out_msgs.push(json!({"role": "user", "content": [block]}));
                    }
                }
                "assistant" => {
                    let mut blocks: Vec<Value> = Vec::new();
                    if let Some(s) = m.get("content").and_then(Value::as_str)
                        && !s.is_empty()
                    {
                        blocks.push(json!({"type": "text", "text": s}));
                    }
                    if let Some(calls) = m.get("tool_calls").and_then(Value::as_array) {
                        for c in calls {
                            let id = c.get("id").and_then(Value::as_str).unwrap_or("");
                            let name = c.pointer("/function/name").and_then(Value::as_str).unwrap_or("");
                            let args_str = c
                                .pointer("/function/arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("{}");
                            let input: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                            blocks.push(json!({"type": "tool_use", "id": id, "name": name, "input": input}));
                        }
                    }
                    if !blocks.is_empty() {
                        out_msgs.push(json!({"role": "assistant", "content": blocks}));
                    }
                }
                _ => {
                    if let Some(s) = m.get("content").and_then(Value::as_str) {
                        last_user_text = s.to_owned();
                        out_msgs.push(json!({"role": "user", "content": s}));
                    } else if let Some(arr_c) = m.get("content").and_then(Value::as_array) {
                        let mut blocks = Vec::new();
                        let mut text_acc = Vec::new();
                        for b in arr_c {
                            if b.get("type").and_then(Value::as_str) == Some("text")
                                && let Some(t) = b.get("text").and_then(Value::as_str)
                            {
                                text_acc.push(t.to_owned());
                                blocks.push(json!({"type": "text", "text": t}));
                            }
                        }
                        if !text_acc.is_empty() {
                            last_user_text = text_acc.join("\n");
                        }
                        out_msgs.push(json!({"role": "user", "content": blocks}));
                    }
                }
            }
        }
    }

    let system = (!system_parts.is_empty()).then(|| system_parts.join("\n\n"));
    (system, out_msgs, last_user_text)
}

pub fn openai_tools_to_anthropic(body: &Value) -> Option<Value> {
    let arr = body.get("tools").and_then(Value::as_array)?;
    let converted: Vec<Value> = arr
        .iter()
        .filter_map(|t| {
            let f = t.get("function")?;
            let name = f.get("name").and_then(Value::as_str)?;
            Some(json!({
                "name": name,
                "description": f.get("description").and_then(Value::as_str).unwrap_or(""),
                "input_schema": f.get("parameters").cloned().unwrap_or_else(|| json!({"type": "object", "properties": {}})),
            }))
        })
        .collect();
    (!converted.is_empty()).then_some(Value::Array(converted))
}

pub async fn dispatch_openai_chat_completions(
    state: crate::api::AppState,
    turn_req: TurnRequest,
    stream: bool,
    conc_guard: Option<crate::risk_guard::ConcurrencyGuard>,
) -> Response {
    let model = turn_req.model.clone();
    let cmpl_id = format!("chatcmpl-{}", &Uuid::new_v4().simple().to_string()[..24]);
    let created = (crate::hub::now_ms() / 1000) as i64;

    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(execute_turn(
        Arc::clone(&state.engine),
        state.hub.clone(),
        state.telemetry.clone(),
        state.pricing.clone(),
        state.controller_epoch.clone(),
        state.max_switch_attempts,
        turn_req,
        tx,
    ));

    if !stream {
        let _hold = conc_guard;
        let mut text = String::new();
        let mut tool_calls: Vec<Value> = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamOut::Delta { text: c } => text.push_str(&c),
                StreamOut::ToolUse { id, name, input } => {
                    tool_calls.push(json!({
                        "id": id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": input.to_string(),
                        }
                    }));
                }
                StreamOut::Done { stop_reason, usage, .. } => {
                    let finish_reason = if stop_reason == "tool_use" || !tool_calls.is_empty() {
                        "tool_calls"
                    } else {
                        "stop"
                    };
                    let prompt_tokens = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0)
                        + usage.get("cache_read_input_tokens").and_then(Value::as_u64).unwrap_or(0)
                        + usage.get("cache_creation_input_tokens").and_then(Value::as_u64).unwrap_or(0);
                    let completion_tokens = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                    let mut msg = json!({
                        "role": "assistant",
                        "content": if text.is_empty() && !tool_calls.is_empty() { Value::Null } else { json!(text) },
                    });
                    if !tool_calls.is_empty() {
                        msg["tool_calls"] = Value::Array(tool_calls);
                    }
                    return Json(json!({
                        "id": cmpl_id,
                        "object": "chat.completion",
                        "created": created,
                        "model": model,
                        "choices": [{
                            "index": 0,
                            "message": msg,
                            "finish_reason": finish_reason,
                        }],
                        "usage": {
                            "prompt_tokens": prompt_tokens,
                            "completion_tokens": completion_tokens,
                            "total_tokens": prompt_tokens + completion_tokens,
                        }
                    }))
                    .into_response();
                }
                StreamOut::Error { http_status, code, message, .. } => {
                    let st = StatusCode::from_u16(http_status).unwrap_or(StatusCode::BAD_GATEWAY);
                    return (
                        st,
                        Json(json!({"error": {"message": message, "type": "api_error", "code": code}})),
                    )
                        .into_response();
                }
                _ => {}
            }
        }
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": {"message": "upstream stream ended unexpectedly", "type": "api_error"}})),
        )
            .into_response();
    }

    let sse_stream = build_openai_sse(rx, conc_guard, cmpl_id, created, model);
    Sse::new(sse_stream).keep_alive(KeepAlive::default()).into_response()
}

fn build_openai_sse(
    mut rx: mpsc::UnboundedReceiver<StreamOut>,
    conc_guard: Option<crate::risk_guard::ConcurrencyGuard>,
    cmpl_id: String,
    created: i64,
    model: String,
) -> impl Stream<Item = Result<Event, Infallible>> {
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Event>();
    tokio::spawn(async move {
        let _hold = conc_guard;
        let mut sent_role = false;
        let mut tool_idx: usize = 0;

        loop {
            let ev = tokio::select! {
                _ = out_tx.closed() => return,
                maybe = rx.recv() => match maybe {
                    Some(v) => v,
                    None => break,
                }
            };
            let done = match ev {
                StreamOut::Delta { text } => {
                    if !sent_role {
                        sent_role = true;
                        let _ = out_tx.send(Event::default().data(
                            json!({
                                "id": cmpl_id, "object": "chat.completion.chunk", "created": created, "model": model,
                                "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": null}]
                            }).to_string()
                        ));
                    }
                    out_tx.send(Event::default().data(
                        json!({
                            "id": cmpl_id, "object": "chat.completion.chunk", "created": created, "model": model,
                            "choices": [{"index": 0, "delta": {"content": text}, "finish_reason": null}]
                        }).to_string()
                    )).is_err()
                }
                StreamOut::ToolUse { id, name, input } => {
                    let idx = tool_idx;
                    tool_idx += 1;
                    out_tx.send(Event::default().data(
                        json!({
                            "id": cmpl_id, "object": "chat.completion.chunk", "created": created, "model": model,
                            "choices": [{
                                "index": 0,
                                "delta": {
                                    "role": "assistant",
                                    "tool_calls": [{
                                        "index": idx,
                                        "id": id,
                                        "type": "function",
                                        "function": { "name": name, "arguments": input.to_string() }
                                    }]
                                },
                                "finish_reason": null
                            }]
                        }).to_string()
                    )).is_err()
                }
                StreamOut::Done { stop_reason, usage, .. } => {
                    let finish_reason = if stop_reason == "tool_use" || tool_idx > 0 { "tool_calls" } else { "stop" };
                    let prompt_tokens = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0)
                        + usage.get("cache_read_input_tokens").and_then(Value::as_u64).unwrap_or(0)
                        + usage.get("cache_creation_input_tokens").and_then(Value::as_u64).unwrap_or(0);
                    let completion_tokens = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                    let _ = out_tx.send(Event::default().data(
                        json!({
                            "id": cmpl_id, "object": "chat.completion.chunk", "created": created, "model": model,
                            "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                            "usage": {
                                "prompt_tokens": prompt_tokens,
                                "completion_tokens": completion_tokens,
                                "total_tokens": prompt_tokens + completion_tokens,
                            }
                        }).to_string()
                    ));
                    let _ = out_tx.send(Event::default().data("[DONE]"));
                    true
                }
                StreamOut::Error { code, message, .. } => {
                    let _ = out_tx.send(Event::default().data(
                        json!({"error": {"message": message, "type": "api_error", "code": code}}).to_string()
                    ));
                    let _ = out_tx.send(Event::default().data("[DONE]"));
                    true
                }
                _ => false,
            };
            if done {
                break;
            }
        }
    });
    futures_util::stream::poll_fn(move |cx| out_rx.poll_recv(cx).map(|opt| opt.map(Ok)))
}
