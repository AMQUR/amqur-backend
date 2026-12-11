import { Global, Module } from '@nestjs/common';
import { TestRunService } from './test-run.service';
import { TestTrafficController } from './test-traffic.controller';

@Global()
@Module({
  controllers: [TestTrafficController],
  providers: [TestRunService],
  exports: [TestRunService],
})
export class TestTrafficModule {}
