import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { ProjectsModule } from './projects/projects.module';
import { ExplorerModule } from './explorer/explorer.module';
import { ChainDataModule } from './chaindata/chaindata.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { AiModule } from './ai/ai.module';
import { FeedbackModule } from './feedback/feedback.module';
import { User } from './users/entities/user.entity';
import { Project } from './projects/entities/project.entity';
import { Wallet } from './chaindata/entities/wallet.entity';
import { Transaction } from './chaindata/entities/transaction.entity';
import { BridgeAddress } from './explorer/entities/bridge-address.entity';
import { AddressLabel } from './explorer/entities/address-label.entity';
import { UsageEvent } from './analytics/entities/usage-event.entity';
import { KnowledgeEntryEntity } from './ai/entities/knowledge-entry.entity';
import { AiModelCheck } from './ai/entities/ai-model-check.entity';
import { ProviderHealthEntry } from './explorer/entities/provider-health.entity';
import { FeedbackEntry } from './feedback/entities/feedback-entry.entity';
import { TokenContract } from './explorer/entities/token-contract.entity';
import { splitDatabaseUrl } from './db-connection.util';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => {
        const { url, ssl } = splitDatabaseUrl(cfg.get<string>('DATABASE_URL', ''));
        return {
          type: 'postgres' as const,
          url,
          entities: [User, Project, Wallet, Transaction, BridgeAddress, AddressLabel, TokenContract, UsageEvent, KnowledgeEntryEntity, AiModelCheck, ProviderHealthEntry, FeedbackEntry],
          synchronize: false,
          migrations: [__dirname + '/migrations/*.{js,ts}'],
          // Vercel sets VERCEL=1 in both its build and runtime environments. Under
          // Vercel, migrations run ONCE per deploy via the Build Command
          // (`npm run build && npm run migration:run` — see DEPLOYMENT.md), not
          // inside every serverless invocation: running migrationsRun:true on every
          // cold start is a race risk with concurrent cold starts and adds latency
          // to the first request of each one. Outside Vercel (local/`node dist/main`),
          // behavior is unchanged — migrations still auto-run on boot.
          migrationsRun: !process.env.VERCEL,
          ssl,
          // Each concurrent serverless invocation opens its own connection pool
          // against Postgres; keep each pool small and pair with a pooled/pgbouncer
          // connection string from the managed Postgres provider (Neon/Supabase
          // both offer one — see DEPLOYMENT.md). Harmless for local/non-Vercel use.
          extra: { max: 5 },
          // TypeORM's default is 10 connect retries × 3 s: an unreachable DB
          // keeps a serverless invocation hanging 30 s+ before it dies. Under
          // Vercel give up fast so api/index.ts can answer with a clear 503.
          ...(process.env.VERCEL ? { retryAttempts: 1, retryDelay: 1000 } : {}),
        };
      },
    }),
    AuthModule,
    UsersModule,
    ProjectsModule,
    ExplorerModule,
    ChainDataModule,
    AnalyticsModule,
    AiModule,
    FeedbackModule,
  ],
})
export class AppModule {}
