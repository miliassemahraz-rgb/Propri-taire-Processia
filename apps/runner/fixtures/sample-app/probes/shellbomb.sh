# Vraie fork-bomb shell : elle ne s'arrête que par la limite de processus et le délai de l'étape.
bomb() { bomb | bomb & }
bomb
sleep 120
