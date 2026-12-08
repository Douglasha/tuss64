# Guia de Implantação — Pesquisa TUSS 64 (Node.js + Tailwind + Docker)

---

## Parte 1 — Implantação no Servidor Interno (Docker)

### 1. Clonar o projeto no servidor
Conecte no servidor via SSH e clone o repositório:

```bash
git clone https://github.com/Douglasha/tuss64.git
cd tuss64
```

### 2. Conferir porta livre no servidor
Como as portas `8000` e `8001` já estão em uso no servidor, o padrão configurado agora é **`8064`**. Confirme se ela (ou outra porta de sua escolha) está livre:

```bash
ss -tulpn | grep :8064
docker ps --format "table {{.Names}}\t{{.Ports}}"
```

### 3. Configurar variáveis de ambiente (`.env`)

```bash
cp .env.example .env
nano .env
```

Preencha:
- `APP_PORT`: porta livre escolhida (ex.: `8064`).
- `ADMIN_USER`: login do administrador inicial (padrão: `admin`).
- `ADMIN_PASSWORD`: senha inicial forte do administrador. *(Usada apenas na criação do primeiro usuário quando `data/users.db` ainda não existe; se ficar em branco, usa `admin123` e exibe aviso para troca imediata.)*
- `SESSION_HOURS`: validade da sessão em horas (padrão: `12`).
- `COOKIE_SECURE`: deixe `0` para HTTP na rede interna, ou `1` se publicar via HTTPS (Nginx/Traefik/Caddy).

### 4. Migrar o banco atual (`tuss64.db`)
O backend Node.js usa exatamente o mesmo formato de banco (`data/tuss64.db`). Para subir já com todos os registros carregados, copie o arquivo da sua máquina para a pasta `data/` no servidor:

```powershell
# Exemplo via PowerShell na sua máquina Windows:
scp C:\Users\damaral\Documents\tuss64\data\tuss64.db usuario@IP_DO_SERVIDOR:/caminho/para/tuss64/data/tuss64.db
```

*(Opcional: se preferir subir vazio, basta pular este passo e carregar os arquivos `.xlsx`/`.txt` da ANS pela tela **⚙ Gerenciar Tabelas** após o login.)*

### 5. Subir o container

```bash
docker compose up -d --build
```

Verifique saúde e logs:

```bash
docker compose ps
curl http://127.0.0.1:8064/api/health
```

Resposta esperada: `{"status":"ok"}`.

### 6. Criar os usuários da equipe
1. Acesse `http://<IP-DO-SERVIDOR>:<APP_PORT>` no navegador.
2. Entre com o usuário administrador configurado no `.env`.
3. Clique em **👥 Usuários** no canto superior direito para cadastrar os usuários da organização.

### Comandos úteis no servidor
- **Ver logs:** `docker compose logs -f tuss64`
- **Reiniciar:** `docker compose restart`
- **Atualizar versão:** `git pull && docker compose up -d --build`
- **Parar:** `docker compose down` *(os dados em `./data/` são preservados)*
- **Backup:** copie a pasta `./data/` (`tuss64.db` e `users.db`).

---

## Parte 2 — Desligar da Máquina Local (Windows)

Se o serviço antigo ainda estiver rodando na porta `8001` na sua máquina:

```powershell
cd C:\Users\damaral\Documents\tuss64
powershell -ExecutionPolicy Bypass -File .\stop.ps1 -Port 8001
```

---

## Parte 3 — Execução Local para Desenvolvimento (Node.js)

Requisitos: Node.js `>= 22.13` (validado em Node 24/26).

```powershell
cd C:\Users\damaral\Documents\tuss64
npm install
npm run build:css
npm start
```

Ou usando o script em segundo plano:

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

Para executar os testes automatizados:

```powershell
npm test
```
