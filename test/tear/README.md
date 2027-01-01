# Modelos con Tear

[Tear](https://github.com/anomalyco/tear) prueba órdenes al azar contra el bot de verdad (`src/bot.ts` con sus dos bucles) y reduce cada fallo a los pasos mínimos. Solo son falsos GitHub, las VMs, el reloj y las pausas. «Reiniciar» es importar `bot.ts` otra vez con el mismo archivo de estado.

- `bun run test:tear` corre las cuatro reglas en medio minuto. No es parte de `make check`.
- Sin caídas ni muertes: agrega `--weight falla=0 --weight muere=0`.
- Una regla por archivo, para que el primer fallo no tape a los demás.

## Fallos abiertos

Hoy `test:tear` sale en rojo por estos fallos; en una corrida corta no siempre aparecen todos. Repite cada uno con `bunx` delante. Si cambia el modelo, el código de repetición puede dejar de servir.

1. Si GitHub falla al poner la etiqueta final, el trabajo se da por no hecho (`src/work.ts`, el `finally` de `handleIssue`; `handleReview` tiene el mismo y no se probó; `src/bot.ts`, el `catch` de `attempt`). Una mención se trabaja otra vez, el tope se devuelve y se puede pasar, y un issue pedido por etiqueta queda en `becario-working` hasta reiniciar. Basta una escritura caída.

   ```sh
   tear test test/tear/repetidos.tear.ts --test repetidos --replay tpbt1_VFBCVAEBnLbVyhA8aBYHAAQKAAAAAgECAAUKAAAECgAAAAIBAgADCgAABAoAAg0ZAAECAAIAAAIDAQECAQIACAoAAAUKAAAAAQACAAAIDQAAAAEAAgAAAAsAAAACAQIAAgsAAAYKAAAAAgECAAUKAIg7N2g
   tear test test/tear/tope.tear.ts --test tope --replay tpbt1_VFBCVAEB_oNlNMXfHdYJAAAKAAAAAQACAAAECgAAAAEAAgAAAQoAAAACAQIABQoAAAANAAAAAQACAAAADAAAAAEAAgAAAQwAAAACAQIABAwAAAYMAAAAAQACAAALDQACARkAAQIAAgAAAgMBAQEAAgAAAA0AAAACAQIACA0AeKC7dQ
   tear test test/tear/working.tear.ts --test working --replay tpbt1_VFBCVAEBJh6xTpcavdkIAAIKAAAAAQACAAAECgAAAAEAAgAAAAoAAAACAQIABQoAAAoNAAAAAQACAAALDQACAxkAAQIAAgAAAgMBAQEAAgAACA0AAAABAAIAAAcLAAAAAQACAAAGCwAAAAEAAgCXnz_E
   ```

2. Si otro trabajo del mismo issue termina mientras la etiqueta espera en la cola, `setState` borra la etiqueta. El pedido tenía 👀 y se descarta como `gone`, sin aviso. No hace falta que nada falle.

   ```sh
   tear test test/tear/pedidos.tear.ts --test pedidos --replay tpbt1_VFBCVAEBwG17c4zi5bIHAAAKAAAAAQACAAADCgAAAAEAAgAABAoAAAABAAIAAAUKAAAAAQACAAAKDQAAAAIBAgAHDQAAAg0AAAABAAIAAAQMAAAAAgECAAYMANikBvs
   ```

3. Si el proceso muere al empezar una mención, antes de poner `becario-working`, la mención ya salió de la cola y `recover` no la ve.

   ```sh
   tear test test/tear/pedidos.tear.ts --test pedidos --replay tpbt1_VFBCVAEBmrQQNN4yqTEFAAMKAAAAAgECAAQKAAAACgABARkAAQAAAQIBAgAJCgAABQoAAAABAAIAAAQGAAAAAQACAAAACgAAAAIBAgAFCgAy10CT
   ```

4. Si al reiniciar falla la lectura de `.github/becario.yml`, `work` cree que el repo ya no existe y suelta su cola. Una etiqueta vuelve a entrar; una mención se pierde.

   ```sh
   tear test test/tear/pedidos.tear.ts --test pedidos --replay tpbt1_VFBCVAEBcciP9fcVrWgFAAAKAAAAAgECAAEKAAAACgABBRkAAQAAAQIBAgAJCgAABAoAAAACAQIAAQoAAAUGAAIEGQABAgACAAACAwEBAgECAAQGAAAFCgAAAAEAAgDYbwMg
   ```

5. Si GitHub se cae después de poner `becario-working` y antes de abrir la VM, el intento se cobra, aunque `bot.ts` dice que lo que no abrió una VM no cuenta. Es el menos grave.

   ```sh
   tear test test/tear/tope.tear.ts --test tope --replay tpbt1_VFBCVAEB53UjQUK6FN8FAAUKAAAAAQACAAAICgACDRkAAQIAAgAAAgMBAQIBAgAACgAABAoAAAABAAIAAAQKAAAAAQACAAAFCgAAAAEAAgACIodZ
   ```
