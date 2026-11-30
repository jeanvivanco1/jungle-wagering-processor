import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./http.controller";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(JSON.stringify({ level: "info", msg: "server_started", port }));
}

bootstrap();
