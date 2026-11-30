# Arquitetura e Decisões Técnicas

## Decisões centrais
- **Precisão monetária (`Money` + `Decimal`):** evita `number`/`float`; valida escala fixa de 2 casas decimais, rejeita valores negativos/NaN/notação científica e bloqueia operações entre moedas distintas.
- **Concorrência por `walletId`:** `SELECT ... FOR UPDATE` dentro de transação SQL isolando a disputa por `walletId` entre múltiplas instâncias sem lock global.
- **Idempotência persistente:** `Idempotency-Key` + hash SHA-256 canônico do payload no banco; replay retorna o mesmo resultado e payload divergente gera conflito (`409`).
- **Ledger imutável e Transactional Outbox:** `wallet_ledger_entries` possui trigger no PostgreSQL contra `UPDATE`/`DELETE`, e eventos (`WagerTransactionProcessed`, `WagerTransactionRejected`, `WalletBalanceChanged`, `WagerTransactionPendingReference`) são gravados na `outbox_messages` na mesma transação do saldo.
- **Autenticação:** `NoopAuthGuard` explícito como ponto de extensão para IdP externo (ex.: OIDC/Keycloak/Zitadel), priorizando invariantes financeiras dentro do tempo disponível.

## Escopo entregue e próximos passos
- Entregue: núcleo de domínio (`Money`, `Wallet`, `WalletLedgerEntry`, `WagerTransaction`, eventos/outbox), `ProcessWagerTransactionUseCase`, store PostgreSQL transacional, endpoints HTTP/saúde/reconciliação e testes iniciais com `bun test`.
- Próximos passos com mais tempo: worker de publicação da outbox com `FOR UPDATE SKIP LOCKED`, consumidor SQS com `InboxMessage`, retry/backoff para `PENDING_REFERENCE` e testes de integração/concorrência em containers reais.
