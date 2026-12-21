use crate::common::{cwd, WAIT};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use zorvo_lib::acp::connection::{AcpConnection, ConnectionEvent};
use zorvo_lib::acp::jsonrpc::{
    error_response, notification, parse_incoming, request, response, Incoming,
};

#[test]
fn builds_newline_free_request_lines() {
    let line = request(7, "session/new", json!({ "cwd": "/w", "mcpServers": [] }));

    assert!(!line.contains('\n'));
    let parsed: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(parsed["jsonrpc"], "2.0");
    assert_eq!(parsed["id"], 7);
    assert_eq!(parsed["method"], "session/new");
    assert_eq!(parsed["params"]["cwd"], "/w");
}

#[test]
fn builds_notifications_without_an_id() {
    let parsed: serde_json::Value =
        serde_json::from_str(&notification("session/cancel", json!({ "sessionId": "a" }))).unwrap();

    assert!(parsed.get("id").is_none());
    assert_eq!(parsed["method"], "session/cancel");
}

#[test]
fn builds_responses_and_errors_for_agent_requests() {
    let ok: serde_json::Value =
        serde_json::from_str(&response(&json!(3), json!({ "x": 1 }))).unwrap();
    assert_eq!(ok["id"], 3);
    assert_eq!(ok["result"]["x"], 1);

    let err: serde_json::Value =
        serde_json::from_str(&error_response(&json!("r-9"), -32601, "Method not found")).unwrap();
    assert_eq!(err["id"], "r-9");
    assert_eq!(err["error"]["code"], -32601);
}

#[test]
fn classifies_a_response_to_our_request() {
    let incoming =
        parse_incoming(r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s"}}"#).unwrap();

    match incoming {
        Incoming::Response { id, result } => {
            assert_eq!(id, 2);
            assert_eq!(result.unwrap()["sessionId"], "s");
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn classifies_an_error_response() {
    let incoming =
        parse_incoming(r#"{"jsonrpc":"2.0","id":5,"error":{"code":-32603,"message":"boom"}}"#)
            .unwrap();

    match incoming {
        Incoming::Response { id, result } => {
            assert_eq!(id, 5);
            assert_eq!(result.unwrap_err()["message"], "boom");
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn classifies_requests_from_the_agent_with_a_string_id() {
    let incoming = parse_incoming(
        r#"{"jsonrpc":"2.0","id":"p-1","method":"session/request_permission","params":{"sessionId":"s"}}"#,
    )
    .unwrap();

    match incoming {
        Incoming::Request { id, method, params } => {
            assert_eq!(id, json!("p-1"));
            assert_eq!(method, "session/request_permission");
            assert_eq!(params["sessionId"], "s");
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn classifies_notifications() {
    let incoming = parse_incoming(
        r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk"}}}"#,
    )
    .unwrap();

    match incoming {
        Incoming::Notification { method, params } => {
            assert_eq!(method, "session/update");
            assert_eq!(params["update"]["sessionUpdate"], "agent_message_chunk");
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn rejects_lines_that_are_not_json_rpc_messages() {
    assert!(parse_incoming("not json").is_err());
    assert!(parse_incoming(r#"{"jsonrpc":"2.0"}"#).is_err());
    assert!(parse_incoming(r#"[1,2]"#).is_err());
    // A response must carry a numeric id: we only ever send numeric ids.
    assert!(parse_incoming(r#"{"jsonrpc":"2.0","id":"x","result":{}}"#).is_err());
}

/// The peer sends untrusted frames before a valid reply to our first request.
/// By the second request, all responses queued by the reader must precede it.
fn replies_to(lines: &[&str]) -> Vec<Value> {
    let script = r#"
        const replies = [];
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
            const msg = JSON.parse(line);
            if (msg.method === 'send') {
                for (const frame of msg.params.lines) {
                    if (frame === 'bad-utf8') process.stdout.write(Buffer.from([0xff, 10]));
                    else console.log(frame);
                }
                console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: 'done' }));
            } else if (msg.method === 'report') {
                console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: replies }));
            } else {
                replies.push(msg);
            }
        });
    "#;
    let (tx, rx) = mpsc::channel();
    let peer = AcpConnection::spawn("node", &["-e".into(), script.into()], &cwd(), &[], |_| {
        Arc::new(move |event| {
            let _ = tx.send(event);
        })
    })
    .unwrap();
    let done = peer
        .request("send", json!({ "lines": lines }), WAIT)
        .unwrap();
    assert_eq!(done, "done");
    let report = peer.request("report", json!({}), WAIT).unwrap();
    let events: Vec<ConnectionEvent> = rx.try_iter().collect();
    assert!(
        events.is_empty(),
        "invalid frames reached the app: {events:?}"
    );
    report.as_array().unwrap().clone()
}

#[test]
fn rejects_each_batch_and_null_id_once_without_dispatching_its_contents() {
    let replies = replies_to(&[
        r#"{"jsonrpc":"2.0","id":null,"method":"session/update"}"#,
        r#"[]"#,
        r#"[{"jsonrpc":"2.0","id":4,"method":"a"},{"jsonrpc":"2.0","method":"b"}]"#,
        r#"[{"jsonrpc":"2.0","id":1,"result":"wrong"}]"#,
    ]);
    assert_eq!(replies.len(), 4);
    for reply in replies {
        assert_eq!(reply["jsonrpc"], "2.0");
        assert_eq!(reply.get("id"), Some(&Value::Null));
        assert_eq!(reply["error"]["code"], -32600);
        assert!(reply["error"]["message"].is_string());
        assert!(reply.get("result").is_none());
    }
}

#[test]
fn rejects_invalid_ids_and_keeps_detectable_ids_on_bad_requests() {
    let replies = replies_to(&[
        r#"{"jsonrpc":"2.0","method":"a","id":true}"#,
        r#"{"jsonrpc":"2.0","method":"b","id":1.5}"#,
        r#"{"jsonrpc":"2.0","method":"c","id":{"key":1}}"#,
        r#"{"jsonrpc":"2.0","method":"d","id":[]}"#,
        r#"{"jsonrpc":"2.0","method":12,"id":"known"}"#,
        r#"{"jsonrpc":"1.0","method":"e","id":-7}"#,
    ]);
    assert_eq!(replies.len(), 6);
    for (index, reply) in replies.iter().enumerate() {
        assert_eq!(reply["error"]["code"], -32600);
        assert_eq!(
            reply.get("id"),
            Some(&json!([null, null, null, null, "known", -7])[index])
        );
    }
}

#[test]
fn invalid_replies_neither_steal_the_pending_request_nor_start_an_error_loop() {
    let replies = replies_to(&[
        r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}}"#,
        r#"{"jsonrpc":"2.0","id":"1","result":"string id"}"#,
        r#"{"jsonrpc":"2.0","id":1,"error":{"message":"missing code"}}"#,
        r#"{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-32603,"message":"both"}}"#,
        r#"{"jsonrpc":"1.0","id":1,"result":123}"#,
        r#"{"jsonrpc":"2.0","id":1}"#,
    ]);
    assert!(replies.is_empty());
}

#[test]
fn malformed_json_and_invalid_utf8_do_not_stop_the_reader() {
    let replies = replies_to(&["{", "bad-utf8"]);
    assert_eq!(replies.len(), 2);
    for reply in replies {
        assert_eq!(reply["error"]["code"], -32700);
        assert_eq!(reply.get("id"), Some(&Value::Null));
    }
}

#[test]
fn malformed_params_are_rejected_only_when_the_sender_expects_a_reply() {
    let replies = replies_to(&[
        r#"{"jsonrpc":"2.0","method":"session/update","params":false}"#,
        r#"{"jsonrpc":"2.0","method":"elicitation/create","id":"x","params":"bad"}"#,
    ]);
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["id"], "x");
    assert_eq!(replies[0]["error"]["code"], -32602);
}

#[test]
fn v1_and_v2_requests_keep_integer_and_string_ids_distinct() {
    for id in [json!(7), json!("7"), json!(-7), json!(u64::MAX)] {
        let frame = json!({"jsonrpc":"2.0", "method":"session/request_permission", "id":id});
        assert_eq!(
            parse_incoming(&frame.to_string()).unwrap(),
            Incoming::Request {
                id,
                method: "session/request_permission".into(),
                params: Value::Null
            }
        );
    }
}
