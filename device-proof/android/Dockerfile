# Stage 1: compile with the full JDK and Gradle; none of this ends up in the final image
FROM eclipse-temurin:21-jdk-alpine AS build

WORKDIR /src
COPY gradlew settings.gradle.kts build.gradle.kts ./
COPY gradle ./gradle
# Separate step so libraries are downloaded again only when the build files change
RUN ./gradlew --no-daemon --quiet dependencies > /dev/null

COPY src ./src
RUN ./gradlew --no-daemon --quiet installDist

# Stage 2: only the Java runtime plus our compiled program
FROM eclipse-temurin:21-jre-alpine

WORKDIR /app
ENV HP_HOST=0.0.0.0
ENV HP_PORT=8788

COPY --from=build /src/build/install/android-device-proof ./

RUN adduser -D -H android-device-proof
USER android-device-proof
EXPOSE ${HP_PORT}
HEALTHCHECK --interval=30s --timeout=3s CMD wget -Y off -qO- "http://127.0.0.1:${HP_PORT}/ping" || exit 1

CMD ["bin/android-device-proof"]
