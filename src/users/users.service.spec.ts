import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { CreateUserDto } from './dto/create-user.dto';

describe('UsersService', () => {
  it('should be defined', () => {
    expect(new UsersService({} as PrismaService)).toBeDefined();
  });
});

describe('UsersService.create authority and scoping', () => {
  function make() {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(
          async ({ data }: { data: Record<string, unknown> }) => ({
            id: 'new-user',
            ...data,
          }),
        ),
      },
      location: {
        findFirst: jest.fn(
          async ({ where }: { where: { id: string; tenantId: string } }) =>
            where.id === 'loc-1' && where.tenantId === 't1'
              ? { id: 'loc-1' }
              : null,
        ),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    return { prisma, svc: new UsersService(prisma as never) };
  }
  const admin = { sub: 'a1', role: 'ADMIN', tenantId: 't1' };
  const superAdmin = { sub: 's1', role: 'SUPER_ADMIN', tenantId: 't0' };
  const dto = (extra: Record<string, unknown> = {}) =>
    ({
      email: 'New.Person@example.invalid',
      password: 'a-long-enough-passphrase',
      firstName: 'New',
      lastName: 'Person',
      tenantId: 't1',
      ...extra,
    }) as never;

  it('an ADMIN cannot create another ADMIN or a SUPER_ADMIN', async () => {
    for (const role of ['ADMIN', 'SUPER_ADMIN']) {
      const { svc, prisma } = make();
      await expect(svc.create(dto({ role }), admin)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.user.create).not.toHaveBeenCalled();
    }
  });

  it('an ADMIN can still create MANAGER and STAFF, and the default is STAFF', async () => {
    for (const [role, expected] of [
      ['MANAGER', 'MANAGER'],
      ['STAFF', 'STAFF'],
      [undefined, 'STAFF'],
    ]) {
      const { svc, prisma } = make();
      await svc.create(dto(role ? { role } : {}), admin);
      expect(prisma.user.create.mock.calls[0][0].data.role).toBe(expected);
    }
  });

  it('a SUPER_ADMIN can create ADMIN and SUPER_ADMIN', async () => {
    for (const role of ['ADMIN', 'SUPER_ADMIN']) {
      const { svc, prisma } = make();
      await svc.create(dto({ role }), superAdmin);
      expect(prisma.user.create.mock.calls[0][0].data.role).toBe(role);
    }
  });

  it('refuses a locationId that does not belong to the target tenant', async () => {
    const { svc, prisma } = make();
    await expect(
      svc.create(dto({ locationId: 'loc-of-another-tenant' }), admin),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.location.findFirst).toHaveBeenCalledWith({
      where: { id: 'loc-of-another-tenant', tenantId: 't1' },
      select: { id: true },
    });
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('accepts a locationId of the target tenant', async () => {
    const { svc, prisma } = make();
    await svc.create(dto({ locationId: 'loc-1' }), admin);
    expect(prisma.user.create.mock.calls[0][0].data.locationId).toBe('loc-1');
  });
});

describe('CreateUserDto password length', () => {
  const check = async (password: string) =>
    validate(
      plainToInstance(CreateUserDto, {
        email: 'new.person@example.invalid',
        password,
        firstName: 'New',
        lastName: 'Person',
      }),
    );

  it('refuses passwords shorter than 12 characters', async () => {
    const errors = await check('elevenchars');
    expect(errors.map((e) => e.property)).toEqual(['password']);
  });

  it('accepts 12 characters', async () => {
    expect(await check('twelve-chars')).toHaveLength(0);
  });
});
