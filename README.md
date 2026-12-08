# Pesquisa TUSS 64

Sistema web interno em **Node.js (Express + `node:sqlite`)** e **Tailwind CSS** para consultar códigos e descrições da TUSS 64 nas tabelas `18`, `19`, `20` e `22` da ANS, com controle de acesso por login/perfis e empacotamento pronto para Docker.

## Stack Tecnológica

- **Backend:** Node.js 24 LTS, Express 5, `node:sqlite` nativo (FTS5 habilitado, sem módulos nativos em C++) e `exceljs` (importação de planilhas `.xlsx` da ANS).
- **Frontend:** HTML + JavaScript vanilla + **Tailwind CSS v4** compilado localmente (100% offline na rede interna).
- **Banco de dados:** SQLite com WAL e FTS5 (`data/tuss64.db` para a base TUSS e `data/users.db` para usuários e sessões).
- **Deploy:** Docker multi-stage (`node:24-slim`) + Docker Compose.

## Funcionalidades

### 1. Pesquisa Unificada (Individual, Lote e Texto)
- **Campo único inteligente**: cole 1 código TUSS, até 5.000 códigos em texto livre ou digite termos/descrições (`Ctrl + Enter` para pesquisar).
- **Modo Automático**:
  - Se detectar códigos de 8 a 10 dígitos, extrai, remove duplicatas e faz busca exata em lote.
  - Se não houver códigos de 8 a 10 dígitos (ou se apenas filtros forem selecionados), executa busca textual/aproximada (FTS5).
  - Permite também forçar **Códigos em lote (exato)** ou **Texto / busca aproximada**.
- **Filtros combinados**: Tabela (`18, 19, 20, 22`) e Forma de envio (`Consolidado` / `Individualizado`).
- **Códigos Não Encontrados**:
  - Resumo com tags/chips, sub-abas **`Resultados Encontrados`** e **`Códigos Não Encontrados`**, botão para copiar lista, exportação dedicada em CSV e ação **`🔍 Buscar aproximado`**.

### 2. Autenticação e Controle de Usuários
- Tela de login (`/login`) protegendo toda a aplicação e APIs (apenas `/api/health` é público para monitoramento/Docker).
- Perfis de acesso:
  - **Administrador (`admin`)**: pesquisa, exportação, atualização de tabelas TUSS e gestão de usuários.
  - **Usuário (`user`)**: pesquisa, exportação e alteração da própria senha.
- Modal **👥 Usuários** (Admin): criar contas, alternar perfil, ativar/desativar, redefinir senha e excluir usuários.
- Senhas com `PBKDF2-SHA256` (200.000 iterações), sessões em cookie `HttpOnly` e limite contra força bruta.

### 3. Gerenciador e Atualização de Tabelas (Admin)
- Atualização granular das tabelas `18`, `19`, `20` e `22` via upload drag-and-drop (`.txt` ou `.xlsx` da ANS) ou pela pasta `data/inbox/`.
- Atualização transacional em segundo plano com barra de progresso em tempo real.

## Implantação no Servidor com Docker

### 1. Clonar o repositório no servidor

```bash
git clone https://github.com/Douglasha/tuss64.git
cd tuss64
```

### 2. Verificar uma porta livre e configurar o `.env`

```bash
ss -tulpn | grep :8064
cp .env.example .env
```

Edite o `.env` ajustando `APP_PORT` (padrão `8064`, já fora das portas `8000`/`8001`) e `ADMIN_PASSWORD`:

```env
APP_PORT=8064
ADMIN_USER=admin
ADMIN_PASSWORD=DefinaUmaSenhaForteAqui
SESSION_HOURS=12
COOKIE_SECURE=0
```

> Se a aplicação ficar atrás de um proxy reverso com HTTPS (Nginx, Traefik, Caddy), altere `COOKIE_SECURE=1`.

### 3. Migrar a base TUSS atual (opcional, recomendado)
O sistema em Node.js é **100% compatível** com o `data/tuss64.db` atual. Copie-o da sua máquina para a pasta `data/` no servidor:

```powershell
scp C:\Users\damaral\Documents\tuss64\data\tuss64.db usuario@IP_DO_SERVIDOR:/caminho/para/tuss64/data/tuss64.db
```

### 4. Subir o container

```bash
docker compose up -d --build
docker compose ps
```

Acesse na rede interna:

```text
http://<IP-DO-SERVIDOR>:8064
```

## Desenvolvimento Local (Node.js >= 22.13)

```bash
npm install
npm run build:css
npm start
```

Testes automatizados:

```bash
npm test
```

## Estrutura do Projeto

- `src/server.js`: servidor Express, rotas de API, upload em streaming e encerramento gracioso.
- `src/auth.js`: autenticação, PBKDF2-SHA256, sessões e CRUD de usuários (`data/users.db`).
- `src/search.js`: motor de busca unificada, lote e FTS5 (`data/tuss64.db`).
- `src/updater.js`: inspeção e atualização transacional de arquivos `.txt` e `.xlsx`.
- `src/styles/input.css`: entrada do Tailwind CSS v4.
- `public/`: `index.html`, `login.html`, `app.js` e `styles.css` (gerado no build).
- `test/`: suíte de testes automatizados (`node --test`).
- `Dockerfile`, `docker-compose.yml`, `.env.example`: empacotamento para produção.
