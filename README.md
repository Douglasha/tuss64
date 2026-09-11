# Pesquisa TUSS 64

Sistema local para pesquisar códigos e descrições da TUSS 64 nos arquivos `Tab_18`, `Tab_19`, `Tab_20` e `Tab_22`.

## Funcionalidades

### 1. Pesquisa Individual & Filtros
- Busca rápida por código ou descrição com destaque nos termos encontrados.
- Filtro por tabela (18, 19, 20 e 22), forma de envio (*Consolidado* ou *Individualizado*) e opção de código exato.
- Seleção de arquivos ativos e ordenação interativa por qualquer coluna.
- Exportação dos resultados encontrados diretamente em formato CSV.

![Pesquisa Individual e Filtros](docs/pesquisa-simples.png)

### 2. Pesquisa em Lote por Texto
- Cole qualquer texto, laudo ou relatório contendo códigos TUSS.
- O sistema extrai automaticamente números de 8 a 10 dígitos, ignora caracteres intermediários e remove duplicatas (até 5.000 códigos por consulta).
- Consulta exata em todas as tabelas da base local.
- **Tratamento de Códigos Não Encontrados**:
  - Resumo com tags/chips delimitadas, sem estourar a tela.
  - Sub-abas de resultados: **`[ 🟢 Códigos Encontrados ]`** e **`[ 🔴 Códigos Não Encontrados ]`**.
  - **Grid dedicado para Não Encontrados** com identificação da extensão do código, botão para copiar lista e ação rápida **`🔍 Buscar aproximado`** para checar variações na pesquisa individual.
  - Exportação dedicada de códigos não encontrados em CSV (`codigos_nao_encontrados.csv`).

![Pesquisa em Lote e Grid de Não Encontrados](docs/pesquisa-lote.png)

### 3. Gerenciador e Atualização de Tabelas
- Atualize qualquer tabela (18, 19, 20 ou 22) de forma modular diretamente pela tela do sistema (botão **⚙ Gerenciar Tabelas**).
- Suporte nativo a arquivos de texto (`.txt`) e planilhas Excel (`.xlsx`) fornecidas pela ANS.
- Reconhecimento automático da tabela pelo cabeçalho, drag-and-drop na dropzone e barra de progresso em tempo real.
- Suporte opcional para ler arquivos copiados na pasta `data/inbox/`.
- Atualizações atômicas e granulares: atualize apenas as tabelas alteradas sem precisar mexer nas demais, com limpeza automática dos arquivos temporários.

![Gerenciador de Tabelas TUSS](docs/gerenciador-tabelas.png)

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
