# Abertura operacional do Almoxarifado

## Fronteira da entrega

O Painel abre com movimentos completos e movimentos legados. O catálogo próprio continua vindo de `warehouse_project_state`, incluindo materiais, mínimos, equipamentos e notas fiscais. Não há alteração dos escritores do estoque.

Os contadores de cautelas consultam separadamente `warehouse_custody_summary`, uma view com `security_invoker` que mantém o RLS da tabela original. A consulta contém somente identificador, situação, vencimento, devolução e situações individuais dos equipamentos. Nunca instala termos parciais no objeto `Project` ou no snapshot de salvamento. A subaba Equipamentos continua carregando os documentos completos. Falha de consulta mostra contadores não conferidos e permite nova tentativa, sem inventar zero.

Instalar a migração `20261208210000_warehouse_custody_summary.sql` antes de publicar o cliente. Ela cria somente a projeção de leitura e recarrega o cache PostgREST, sem regravar os termos existentes.

Orçamento, composições analíticas, aditivos, capítulos e tarefas só são solicitados pelo Painel ao usar **Carregar análises da obra**. Divergência contra o planejado e consumo por capítulo ficam indisponíveis até a confirmação dessas coleções. Uma falha oferece nova tentativa sem desmontar o resumo operacional nem apresentar valores ausentes como zero. As outras subabas mantêm seus requisitos de dados.

## Cálculos

`computeWarehouseRows` agrupa os movimentos por material dentro da chamada, antes da valoração. Reutiliza as mesmas regras de custo, ordem estável para lançamentos no mesmo instante, estornos e saldo negativo. Não mantém cache entre operações.

O Painel não precisa calcular valoração para mostrar perdas, mínimos, cautelas e faturas. Nessa projeção específica, também não consulta planejamento antes de ele ser carregado. Os demais consumidores continuam recebendo a projeção completa por padrão.

## Evidência reproduzível

`src/lib/warehousePerformance.test.ts` usa uma obra sintética determinística com 570 materiais e 2.191 movimentos. Antes da mudança, a mediana de sete execuções foi 14,6814 ms. Depois, o teste focado mediu 1,8240 ms. O hash SHA-256 da projeção completa permaneceu `c8f38c0ccbb5e8feeae6a16225fd133dabb0d9dfdfa95821d275cf4f770dc4be`.

Esse resultado mede o cálculo local e não inclui consultas SQL, transferência ou renderização. A referência anterior observada no Lovable, na mesma obra, foi 47,734 s para a recarga do Painel na prévia e 28,043 s no site publicado; Entrada permaneceu carregando por pelo menos 45,439 s na prévia. A validação após publicação deve repetir o procedimento e distinguir primeira abertura de navegação com dados já carregados. A inspeção das requisições encontrou páginas de cautelas com vários megabytes, justificando separar os contadores dos documentos completos.

Os testes também conferem os resultados contra a valoração individual, limitam a leitura repetitiva dos movimentos e preservam o documento de entrada. As regras de salvamento, auditoria, revisão e paginação do servidor não são alteradas nesta entrega.
