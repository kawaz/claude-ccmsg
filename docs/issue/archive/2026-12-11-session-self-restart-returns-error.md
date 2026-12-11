---
title: "tool session で自分を restart すると、結果は返らないはずが「daemon から返事が無かった」の文が返る"
status: resolved
category: bug
created: 2026-12-11
close_reason: implemented
close_ref: "DR-0078 §9"
---

# tool session で自分を restart すると、結果は返らないはずが「daemon から返事が無かった」の文が返る

## 現象 (2026-12-11、実機)

統括のセッションが `session` の `{ op: "restart", session_id: <自分> }` を呼ぶと、プロセスが止まる前に tool の結果として次の文が会話に入った。

```
ccmsg の daemon から返事が無かった: the pipe ended before the reply。restart が済んだか確かめられなかった。`peers` で確かめる
```

その後プロセスは止まり、同じ id で開き直された (最初のプロンプトは `process resumed`、daemon.log に `session_restart: ... terminated=true exit_code=0`、新しいプロセスの記録あり)。再起動そのものは成功している。

## 問題

DR-0078 と tool の説明は「自分のセッションを restart / stop すると結果は返らない」としている。実際には、daemon が止める手順で中継プロセスの接続が先に切れ、module が「返事が無かった、`peers` で確かめる」と答えてしまう。止まるまでの間にモデルがこの文を読んで `peers` を呼んだり、restart を呼び直したりしうる。

## 次に行うこと

- 自分を対象にした restart / stop で、接続が切れて返事が無い時は、結果を返さない (または「止めている」とだけ返す) ようにする。module は呼んだ op と対象が自分かを知っている
- 実機の確認の手順 (DR-0078) の「自分の restart」に、この観測を足す
