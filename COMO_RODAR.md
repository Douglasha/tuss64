# Como colocar o servico de pe

Este projeto roda com Python puro, sem instalar dependencias externas. O arquivo principal e o `app.py`, que sobe um servidor local na porta `8000`.

## 1. Abrir o PowerShell na pasta do projeto

```powershell
cd C:\Users\douglasamaral\Documents\tuss64
```

## 2. Conferir se o Python esta disponivel

```powershell
python --version
```

O sistema foi validado com Python `3.13.9`.

### Ambiente virtual (opcional)

Na pasta do projeto, crie o ambiente uma unica vez:

```powershell
python -m venv .venv
```

O `start.ps1` usa automaticamente esse ambiente quando ele existe.
Nao e preciso ativar o ambiente nem instalar pacotes com pip.
Para rodar diretamente no terminal:

```powershell
.\.venv\Scripts\python.exe app.py
```

## 3. Subir o servico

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
http://127.0.0.1:8000
```

## 4. Subir em segundo plano

Se quiser iniciar sem prender o terminal:

```powershell
Start-Process -FilePath python -ArgumentList @('-u','app.py') -WorkingDirectory 'C:\Users\douglasamaral\Documents\tuss64' -WindowStyle Hidden -PassThru
```

O PowerShell vai mostrar o `Id` do processo. Guarde esse numero para parar o servico depois.

## 5. Verificar se esta respondendo

Teste a pagina principal:

```powershell
Invoke-WebRequest -UseBasicParsing -Uri http://127.0.0.1:8000 -TimeoutSec 5
```

Teste a API de busca:

```powershell
Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8000/api/search?q=60000015&exact=1' -TimeoutSec 5
```

Se os comandos retornarem `StatusCode 200`, o servico esta de pe.

## 6. Parar o servico

Modo mais simples, usando o script pronto:

```powershell
powershell -ExecutionPolicy Bypass -File .\stop.ps1
```

Se voce iniciou em segundo plano e sabe o `Id` do processo:

```powershell
Stop-Process -Id 26260
```

Troque `26260` pelo `Id` retornado no seu computador.

Se nao souber o `Id`, liste os processos Python:

```powershell
Get-Process python -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,StartTime,Path
```

Depois pare o processo correto:

```powershell
Stop-Process -Id NUMERO_DO_PROCESSO
```

## 7. Reiniciar o servico

```powershell
powershell -ExecutionPolicy Bypass -File .\stop.ps1
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

## Observacoes

- Os dados nao acompanham o clone do GitHub. Copie `Tab_18.txt`, `Tab_19_1.txt`, `Tab_19_2.txt`, `Tab_20.txt` e `Tab_22.txt` para a pasta do projeto. Sem eles, as pesquisas ficam vazias.
- Se o banco nao existir ou estiver desatualizado, o proprio `app.py` recria o indice na primeira busca. Isso pode demorar porque os arquivos `.txt` sao grandes.
- A porta usada pelo sistema e `8000`.
- O endereco do sistema e sempre local: `http://127.0.0.1:8000`.
