# Distributed Wagering Processor

Serviço financeiro de processamento de transações de apostas em Bun + TypeScript estrito + NestJS + PostgreSQL + LocalStack (SQS).

## Como rodar localmente

1. Subir PostgreSQL e LocalStack:
   `docker compose up -d`
2. Aplicar schema inicial no PostgreSQL:
   `psql postgresql://wagering:wagering_password@localhost:5432/wagering_db -f db/schema.sql`
3. Instalar dependências e rodar testes:
   `bun install`
   `bun test`
4. Subir a API:
   `bun run start`
