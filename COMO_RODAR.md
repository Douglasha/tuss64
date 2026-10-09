# Como colocar o serviço de pé

Este projeto roda com Python puro, sem instalar dependências externas. O arquivo principal é o `app.py`, que sobe um servidor local na porta `8001`.

## 1. Abrir o PowerShell na pasta do projeto

```powershell
cd C:\Users\damaral\Documents\tuss64
```

## 2. Conferir se o Python está disponível

```powershell
python --version
```

O sistema foi validado com Python `3.13`.

### Ambiente virtual (opcional)

Na pasta do projeto, crie o ambiente uma única vez:

```powershell
python -m venv .venv
```

O `start.ps1` usa automaticamente esse ambiente quando ele existe.
Não é preciso ativar o ambiente nem instalar pacotes com pip.
Para rodar diretamente no terminal:

```powershell
.\.venv\Scripts\python.exe app.py
```

## 3. Subir o serviço

Modo mais simples, usando o script pronto:

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

Para deixar o servidor aberto no terminal:

```powershell
python app.py
```

Depois acesse no navegador:

```text
http://127.0.0.1:8001
```

## 4. Subir em segundo plano

Se quiser iniciar sem prender o terminal:

```powershell
Start-Process -FilePath python -ArgumentList @('-u','app.py') -WorkingDirectory 'C:\Users\damaral\Documents\tuss64' -WindowStyle Hidden -PassThru
```

O PowerShell vai mostrar o `Id` do processo. Guarde esse número para parar o serviço depois.

## 5. Verificar se está respondendo

Teste a página principal:

```powershell
Invoke-WebRequest -UseBasicParsing -Uri http://127.0.0.1:8001 -TimeoutSec 5
```

Teste a API de busca:

```powershell
Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8001/api/search?q=60000015&exact=1' -TimeoutSec 5
```

Se os comandos retornarem `StatusCode 200`, o serviço está de pé.

## 6. Parar o serviço

Modo mais simples, usando o script pronto:

```powershell
powershell -ExecutionPolicy Bypass -File .\stop.ps1
```

Se você iniciou em segundo plano e sabe o `Id` do processo:

```powershell
Stop-Process -Id NUMERO_DO_PROCESSO
```

Se não souber o `Id`, liste os processos Python:

```powershell
Get-Process python -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,StartTime,Path
```

Depois pare o processo correto:

```powershell
Stop-Process -Id NUMERO_DO_PROCESSO
```

## 7. Reiniciar o serviço

```powershell
powershell -ExecutionPolicy Bypass -File .\stop.ps1
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

## 8. Atualização das Tabelas

1. Acesse o sistema pelo navegador: `http://127.0.0.1:8001`.
2. Clique no botão **⚙ Gerenciar Tabelas** no canto superior direito.
3. Arraste ou selecione os arquivos (`.txt` ou planilhas `.xlsx`) baixados da ANS (pode ser apenas uma tabela, como `Tab_18.xlsx`, ou várias juntas).
4. O sistema valida automaticamente o cabeçalho e identifica a tabela correspondente.
5. Clique em **Iniciar Atualização**. O processo ocorre em segundo plano com barra de progresso em tempo real, sem travar as buscas. Os arquivos temporários enviados são automaticamente excluídos após a importação.

## Observações

- A base de dados ativa fica em `data/tuss64.db`.
- Atualizações granulares preservam as tabelas que não foram enviadas.
- A porta usada pelo sistema é `8001`.
- O endereço do sistema é sempre local: `http://127.0.0.1:8001`.
