// Las pruebas usan VMs de mentira: va aquí para que `bun test` a secas funcione igual que `make check`.
process.env.BECARIO_SANDBOX = "fake";
// Las pruebas cuentan con los modelos por defecto sin llaves: las de quien las corre cambiarían la lista.
for (const name of ["BECARIO_MODELS", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "BECARIO_GATEWAY_URL", "BECARIO_GATEWAY_KEY", "BECARIO_GATEWAY_MODELS", "BECARIO_PRIVATE_DEPS", "BECARIO_REGISTRY_TOKENS"]) {
  delete process.env[name];
  delete process.env[`${name}_FILE`];
}
