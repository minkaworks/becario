# Modelos con Tear

[Tear](https://github.com/anomalyco/tear) prueba órdenes al azar contra el bot de verdad (`src/bot.ts` con sus dos bucles) y reduce cada fallo a los pasos mínimos. Solo son falsos GitHub, las VMs, el reloj y las pausas. «Reiniciar» es importar `bot.ts` otra vez con el mismo archivo de estado.

- `bun run test:tear` corre las cuatro reglas en medio minuto. No es parte de `make check`.
- Sin caídas ni muertes: agrega `--weight falla=0 --weight muere=0`.
- Una regla por archivo, para que el primer fallo no tape a los demás.

## Cuándo correrlo

Al tocar la cola: `src/store.ts`, `src/watch.ts`, `src/bot.ts` o las etiquetas de `src/work.ts`. Si falla, repite con el comando que imprime y pregúntate primero si es el bot o el modelo: quitar `becario-working`, por ejemplo, es parar un trabajo y no perderlo.

## Lo que encontró

Seis fallos, ya arreglados. Al quitar el arreglo de 1, 2, 4 o 5, vuelve a salir en rojo.

1. Si GitHub no dejaba poner la etiqueta final, el trabajo se repetía y el tope del día se devolvía.
2. Un trabajo por mención borraba la etiqueta de otro pedido que esperaba en la cola.
3. `recover` hacía lo mismo al reiniciar.
4. Si el proceso moría al empezar una mención, la mención se perdía.
5. Si al reiniciar no se podía leer `.github/becario.yml`, se soltaba la cola de ese repo.
6. Si GitHub se caía antes de abrir la VM, el intento se cobraba.
