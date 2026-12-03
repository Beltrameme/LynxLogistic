# Se construye desde la raíz del repo, para llevarse los esquemas del backend:
#   docker build -f motor/Dockerfile -t lynx-motor:0.1.0 .
FROM python:3.12-slim
WORKDIR /app
COPY motor/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY motor/lynx_motor lynx_motor
COPY server/current/planning/schema esquemas
ENV MOTOR_ESQUEMAS=/app/esquemas PYTHONUNBUFFERED=1
USER nobody
EXPOSE 8180
CMD ["python", "-m", "lynx_motor.servicio"]
