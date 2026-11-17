FROM node:latest

WORKDIR /app

# handy when you need to poke around inside the container
RUN apt-get update && apt-get install -y vim less curl
# json-server fakes the API when it's down, http-server is for a quick look at the built site
RUN npm install -g json-server@0.9.6 http-server@0.9.0

COPY . .
RUN npm install
RUN npm run build

EXPOSE 3000
CMD ["npm", "start"]
