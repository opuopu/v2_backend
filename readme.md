# Express + Prisma + TypeScript Backend Boilerplate

A production-ready starter template for building robust REST APIs with **Express.js**, **Prisma ORM (v7)**, **PostgreSQL**, and **TypeScript**.

---

## ✨ Features

- **TypeScript**: Strict type-checking and developer productivity
- **Express.js**: Fast, unopinionated web framework
- **Prisma ORM**: Type-safe database queries with PostgreSQL
- **Authentication**: JWT authentication with Access and Refresh tokens
- **Role-Based Authorization**: Configurable role guards (`admin`, `user`)
- **Validation**: Request body/cookie validation using **Zod**
- **Error Handling**: Centralized global error handling with support for Prisma, Zod, and custom `AppError`
- **Password Security**: Password hashing with `bcryptjs`
- **Code Quality**: ESLint and Prettier preconfigured
- **Graceful Shutdown**: Handlers for `SIGTERM`, `SIGINT`, unhandled rejections, and uncaught exceptions

---

## 📁 Project Structure

```text
├── prisma/
│   ├── schema.prisma          # Prisma schema definition
│   └── seed.ts                # Database seed script (super admin)
├── src/
│   ├── app.ts                 # Express application setup
│   ├── server.ts              # Server bootstrap and graceful shutdown
│   ├── config/                # Environment variables and configuration
│   ├── errors/                # Custom error classes and Prisma/Zod handlers
│   ├── interface/             # Global TypeScript interfaces
│   ├── lib/                   # Prisma client instance configuration
│   ├── middlewares/           # Auth, validation, and error middlewares
│   ├── modules/               # Feature-based modular architecture
│   │   ├── Auth/              # Login, register, refresh-token
│   │   └── User/              # User CRUD and management
│   ├── routes/                # Central route aggregator
│   └── utils/                 # Utility helpers (catchAsync, sendResponse)
├── .env.example               # Example environment variables
├── package.json
└── tsconfig.json
```

---

## 🚀 Getting Started

### 1. Prerequisites

- **Node.js** >= 18.x
- **PostgreSQL** database (Local or cloud like Neon, Supabase, Render)
- **npm** or **pnpm** or **yarn**

### 2. Installation

```bash
# Clone repository
git clone <repository-url>
cd <project-folder>

# Install dependencies
npm install
```

### 3. Environment Setup

Create a `.env` file in the root directory:

```bash
cp .env.example .env
```

Configure your environment variables in `.env`:

```env
NODE_ENV=development
PORT=5000
DATABASE_URL="postgresql://username:password@localhost:5432/my_database?schema=public"
BCRYPT_SALT_ROUND=12
JWT_ACCESS_SECRET=your_jwt_access_secret
JWT_ACCESS_EXPIRES_IN=1d
JWT_REFRESH_SECRET=your_jwt_refresh_secret
JWT_REFRESH_EXPIRES_IN=30d
```

### 4. Database Setup & Migrations

```bash
# Generate Prisma Client
npm run db:generate

# Run initial migration
npm run db:migrate

# Seed database (creates default admin)
npm run db:seed
```

### 5. Running the Application

```bash
# Start development server (with hot reload)
npm run dev

# Build for production
npm run build

# Start production server
npm run start
```

---

## 🔐 API Endpoints

### Auth (`/api/v1/auth`)

| Method | Endpoint | Description | Access |
|---|---|---|---|
| `POST` | `/api/v1/auth/register` | Register a new user | Public |
| `POST` | `/api/v1/auth/login` | Login with credentials | Public |
| `POST` | `/api/v1/auth/refresh-token` | Refresh access token | Public (Cookie) |

### Users (`/api/v1/users`)

| Method | Endpoint | Description | Access |
|---|---|---|---|
| `POST` | `/api/v1/users` | Create user | Admin |
| `GET` | `/api/v1/users` | List users (pagination, search, filter) | Admin |
| `GET` | `/api/v1/users/:id` | Get user by ID | Admin, User |
| `PATCH` | `/api/v1/users/:id` | Update user | Admin |
| `DELETE` | `/api/v1/users/:id` | Delete user | Admin |

---

## 🛠️ Adding a New Module

To add a new feature module (e.g. `Product`):

1. Define the model in `prisma/schema.prisma` and run `npm run db:migrate`.
2. Create folder `src/modules/Product/`:
   - `product.interface.ts` (if needed)
   - `product.constant.ts`
   - `product.validation.ts`
   - `product.service.ts`
   - `product.controller.ts`
   - `product.route.ts`
3. Register the route in `src/routes/index.ts`.

---

## 📜 Scripts

| Script | Command | Description |
|---|---|---|
| `npm run dev` | `ts-node-dev ...` | Start development server |
| `npm run build` | `tsc` | Compile TypeScript to JavaScript |
| `npm start` | `node dist/server.js` | Run compiled production build |
| `npm run db:generate` | `prisma generate` | Generate Prisma client |
| `npm run db:migrate` | `prisma migrate dev` | Apply migrations |
| `npm run db:seed` | `tsx prisma/seed.ts` | Seed database |
| `npm run db:studio` | `prisma studio` | Open Prisma Studio GUI |
| `npm run lint` | `eslint src ...` | Lint source files |
| `npm run prettier:fix` | `prettier --write ...` | Format code |

---

## 📄 License

ISC
