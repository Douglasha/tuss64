# Pesquisa TUSS 64

Sistema local para pesquisar códigos e descrições da TUSS 64 nos arquivos `Tab_18`, `Tab_19`, `Tab_20` e `Tab_22`.

![Tela principal do Pesquisa TUSS 64](docs/tela-principal.svg)

## Funcionalidades

- Pesquisa em lote: cole o texto no campo **Pesquisa em lote** e clique em **Extrair e pesquisar códigos**. O sistema extrai números de 8 a 10 dígitos, remove repetições e consulta os códigos exatos em todas as tabelas, sem os filtros da pesquisa individual.
- Resumo dos códigos encontrados e lista dos não encontrados na base local. Até 5.000 códigos únicos por lote; os resultados são adicionados à lista acumulada e podem ser exportados em CSV.

- Busca por código ou texto.
- Filtro por tabela e forma de envio.
- Opção de busca por código exato.
- Lista acumulada de resultados: novas pesquisas mantêm os itens anteriores.
- Botão **Limpar** para zerar filtros e resultados.
- Exportação da lista acumulada para CSV.
- Índice local em SQLite para acelerar as consultas.

## Requisitos

- Python 3 instalado.
- PowerShell no Windows.

O sistema foi validado com Python `3.13.9`.

## Como rodar

Entre na pasta do projeto:

```powershell
cd C:\Users\douglasamaral\Documents\tuss64
```

Suba o serviço:

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

Acesse:

```text
http://127.0.0.1:8000
```

## Como parar

```powershell
powershell -ExecutionPolicy Bypass -File .\stop.ps1
```

## Reiniciar

```powershell
powershell -ExecutionPolicy Bypass -File .\stop.ps1
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

## Arquivos principais

- `app.py`: aplicação web e API de busca.
- `start.ps1`: inicia o serviço local na porta `8000`.
- `stop.ps1`: para o serviço local.
- `COMO_RODAR.md`: guia operacional com comandos detalhados.
- `tuss64_index.db`: banco local gerado a partir dos arquivos `.txt`.

## Dados locais

Os arquivos `.txt`, `.db`, logs e cache Python são ignorados pelo Git. Eles devem permanecer apenas no ambiente local.
