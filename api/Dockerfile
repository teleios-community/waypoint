FROM node:latest

WORKDIR /app

# handy when you need to poke around inside the container
RUN apt-get update && apt-get install -y vim less curl netcat-openbsd postgresql-client
# pm2 to watch the process, lt to share a local API with the mobile team
RUN npm install -g pm2@2.10.4 localtunnel@1.8.3

COPY . .
RUN npm install
RUN npm run build

EXPOSE 8080
CMD ["npm", "start"]
