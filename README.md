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
- Índice local em SQLite com FTS5 para buscas instantâneas.
- **Gerenciador e Atualização de Tabelas**: Atualize qualquer tabela (18, 19, 20 ou 22) diretamente pela interface web com drag-and-drop de arquivos `.txt` ou via pasta `data/inbox/`, sem precisar colar arquivos na raiz do projeto. Atualizações granulares preservam as demais tabelas intactas.

## Requisitos

- Python 3 instalado.
- PowerShell no Windows.

O sistema foi validado com Python `3.13`.

## Como rodar

Entre na pasta do projeto:

```powershell
cd C:\Users\damaral\Documents\tuss64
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

## Atualização das Tabelas

Para atualizar as tabelas de tempos em tempos:
1. Abra o sistema no navegador: `http://127.0.0.1:8000`.
2. Clique no botão **⚙ Gerenciar Tabelas** no topo da tela.
3. Arraste ou selecione os arquivos (`.txt` ou planilhas `.xlsx`) fornecidos pela ANS (ex: somente `Tab_18.xlsx`, `Tab_18.txt`, ou vários juntos). O sistema identifica automaticamente a tabela correspondente.
4. Clique em **Iniciar Atualização**. A base é atualizada e os arquivos temporários são limpos automaticamente após o término.

## Arquivos principais

- `app.py`: aplicação web, API de busca e rotas de administração.
- `updater.py`: motor de ingestão, validação de arquivos, indexação e atualização transacional.
- `start.ps1`: inicia o serviço local na porta `8000`.
- `stop.ps1`: para o serviço local.
- `COMO_RODAR.md`: guia operacional detalhado.
- `data/tuss64.db`: banco SQLite de alta performance com índices e FTS5.
- `data/inbox/`: pasta opcional para depósito de novos arquivos para carga local.

## Dados locais

Os arquivos `.txt`, `.db`, logs e cache Python são ignorados pelo Git. Eles permanecem apenas no ambiente local.
